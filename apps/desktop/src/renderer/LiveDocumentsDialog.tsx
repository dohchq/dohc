import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { LiveNoteRecord } from "@dohc/workspace-contracts/live-note";
import {
  readLiveStopRefusal,
  liveStopRefusalForRow,
  liveStopMessage,
  LIVE_STOP_EDITS_PENDING_RESUME,
  LIVE_STOP_WAITING,
  LIVE_STOP_SERVER_NOT_READY,
  isLiveStopWaiting,
  liveStopOffersResume,
  liveStopAction,
  SAFE_REFUSAL_MESSAGES,
  type LiveStopRefusal,
} from "../ipc/liveEditingStop";
import { Overlay } from "./Overlay";
import { errorDetails } from "./shell/copyDetails";
import { CopyButton } from "./ui/CopyButton";
import { EmptyState, SecondaryButton } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import { useRequestSequence } from "./useRequestSequence";
import { keptEditsLabel } from "./liveQueueState";
import { formatShortTime } from "./time";
import { historyHeldWords } from "@dohc/interface-words/notices";

export type LiveDocumentRow = {
  path: string;
  status: "ready" | "preparing" | "paused" | "unavailable" | "retired";
  reason?:
    | "document-unavailable"
    | "workspace-changed"
    | "session-host-refused"
    | "session-host-diverged"
    | "live-document-without-lineage"
    | "live-seed-fidelity-refused"
    | "live-document-too-large"
    | "live-edit-unadmitted"
    | "conflict-parent-withheld"
    | "live-history-over-budget"
    | "live-start-failing"
    | "note-format-old";
  /** The server's word for why the row isn't live, and since when, as an ISO time. A live-start-failing row has it. */
  failure?: { word: string; since: string };
  /** A live row whose History save the server holds over its read budget, since when as an ISO time. */
  historyHeld?: { since: string; limitBytes: number };
  canResume: boolean;
  /** A retired row's: its owner's Pause or Stop retired it, not the server. */
  stopped?: boolean;
  /** The server answered this computer's Stop, which finishes once this computer has the server's last save. */
  stopping?: true;
  /** The server refused this document's edits for good, and dohc keeps them where `storedOn` says. */
  quarantine?:
    | "paused"
    | "retrying"
    | "stopping"
    | "not-written"
    | "cannot-write"
    | "copied"
    | "unreadable";
  /** The server keeps them in an earlier copy of the workspace, copied or not. */
  earlier?: true;
  saveOnly?: true;
  /** Save-only edits whose live editing session ended with their page's live lineage. */
  sessionEnded?: true;
  storedOn?: "this-computer" | "server";
  /** Those kept edits' incident, so Save recovery copy saves what the row shows. */
  incident?: string;
  /** The server's document at this path, so Stop and Try again act on it alone. */
  objectId: string;
  record?: LiveNoteRecord;
  movedTo?: string;
};

/** What a Stop did with edits the server refused. */
export type LiveDocumentStopResult = { keptEdits: "none" | "recovered" | "kept" };
/** A Stop the dialog asked for, until an opening shows or reports its answer.
 * The shell keeps it, so a reopened dialog shows it; `shownIn` is the opening that does. */
export type LiveDocumentStopRunning = {
  workspaceId: string;
  path: string;
  objectId: string;
  again?: LiveDocumentStopAgain;
  /** The row the Stop started from, for a notice when a later opening doesn't list it. */
  row?: LiveDocumentRow;
  answer: Promise<LiveDocumentStopResult>;
  shownIn: object;
};
/** The kept edits a Try again runs the Stop for: their document, and why the Stop waits. */
export type LiveDocumentStopAgain = { objectId: string; recovery: "not-written" | "stopping" };

/** One read: the latest active documents, then the next page of stopped ones. */
export type LiveDocumentPage = {
  documents: LiveDocumentRow[];
  nextCursor: string | null;
};

/** A share whose live editing did not start. */
export type LiveRefusalRow = {
  shareId: string;
  paths: string[];
  code: string;
  message: string;
};

/** One page of refused shares. Only the cursor says whether more exist: an
 * empty page proves nothing about the next one. */
export type LiveRefusalPage = {
  refusals: LiveRefusalRow[];
  nextCursor: string | null;
};

export type LiveDocumentsDialogProps = {
  workspaceId: string;
  load: (workspaceId: string, retiredAfter?: string) => Promise<LiveDocumentPage>;
  /** Stops the row's document, named by the server's `objectId`. */
  stop: (
    workspaceId: string,
    path: string,
    objectId: string,
    again?: LiveDocumentStopAgain,
  ) => Promise<LiveDocumentStopResult>;
  resume: (workspaceId: string, path: string) => Promise<unknown>;
  /** Told when a Stop wrote refused edits into the file, or kept them on this computer. */
  onStopped?: (path: string, keptEdits: "recovered" | "kept") => void;
  /** A Stop refused after its dialog closed; the shell owns its retry and notice. */
  onStopPending?: (
    workspaceId: string,
    path: string,
    objectId: string,
    refusal: LiveStopRefusal,
  ) => void;
  /** The Stop still running from this or an earlier opening, kept by the shell. */
  stopRunning?: RefObject<LiveDocumentStopRunning | null>;
  /** Counts Stops that finished outside the dialog, so an open list shows them. */
  stopsFinished?: number;
  /** The row a notice opened this dialog for. */
  reveal?: string;
  /** Writes the kept edits a row shows next to its file, settling when the save ends. The shell reports the result. */
  saveRecoveryCopy?: (workspaceId: string, path: string, incident?: string) => Promise<void>;
  /** Reads again the kept edits of a row dohc could not read, named by its incident. */
  readKeptEdits?: (workspaceId: string, objectId: string, incident: string) => Promise<void>;
  /** Duplicates a held row's file beside it and opens the copy, which can go
   * live. Settles when the copy is made or failed; the shell reports a failure. */
  makeCopy?: (workspaceId: string, path: string) => Promise<void>;
  /** The rows of edits a restore set aside on this computer, which the list
   * shows when it cannot read the server's list. */
  setAside?: readonly LiveDocumentRow[];
  /** One page of refused shares, from the share id the previous page ended on. */
  loadRefusals: (workspaceId: string, after?: string) => Promise<LiveRefusalPage>;
  retryRefusal: (workspaceId: string, shareId: string) => Promise<void>;
  onClose: () => void;
  /** Reported to the shell, which owns the toast and the Notices row. The
   * retry returns false once this workspace scope is gone, so the shell can
   * offer to reopen the dialog instead of running work nobody can see. With
   * `waiting`, the Stop of that document is waiting, and `message` is the
   * whole body, without the error's words. */
  onError: (
    message: string,
    error: unknown,
    retry: () => boolean,
    waiting?: LiveStopWaitingNotice,
  ) => void;
};

/** A waiting Stop's notice: its title, and the document whose notice it replaces. */
export type LiveStopWaitingNotice = {
  title: string;
  objectId: string;
};

type Work =
  | { kind: "reload" }
  | { kind: "more"; cursor: string }
  | { kind: "stop"; path: string; objectId: string; again?: LiveDocumentStopAgain }
  | { kind: "resume"; path: string }
  | { kind: "read"; path: string; objectId: string; incident: string };
type ListState =
  | { kind: "loading" }
  | { kind: "ready"; rows: LiveDocumentRow[]; nextCursor: string | null }
  | { kind: "unknown" };
// Refresh repeats both reads without enrolling a share twice.
type RefusalWork =
  | { kind: "page"; cursor?: string }
  | { kind: "retry"; shareId: string; label: string }
  | { kind: "refresh" };
type RefusalState =
  | { kind: "loading" }
  | { kind: "ready"; rows: LiveRefusalRow[]; nextCursor: string | null }
  | { kind: "unknown" };
type Scope = { live: boolean };

const readFailedMessage = "dohc could not load this workspace's live pages.";
const refusalsReadFailedMessage = "dohc could not load shares where live editing did not start.";
const REFUSAL_SENTENCE = "Live editing did not start for this share.";
// Enough files to recognize the share without turning a row into a listing.
const REFUSAL_PATHS_SHOWN = 5;

const REFUSAL_REASONS: Record<string, string> = {
  quota_exceeded:
    "This server reached its limit for live pages. Stop live editing on pages you are not using, or check the server limits.",
  bad_request:
    "The server could not turn on live editing for this share. Copy the details to check the server setup.",
  conflict:
    "This share no longer matches your workspace or page. Check its files and sync, then try again.",
  not_found:
    "The server could not find this share or workspace. Check the share before trying again.",
};
function refusalReason(row: LiveRefusalRow): string {
  return Object.hasOwn(REFUSAL_REASONS, row.code)
    ? REFUSAL_REASONS[row.code]!
    : "Copy the details to check the server setup before trying again.";
}

function isMutation(work: Work): work is Extract<Work, { kind: "stop" | "resume" }> {
  return work.kind === "stop" || work.kind === "resume";
}

const rowIdentity = (row: LiveDocumentRow) =>
  row.saveOnly ? `${row.path}\n${row.incident}` : row.path;

// Each response refreshes current documents and retained queues. The newest
// row replaces the same path or retained incident; stopped history stays.
function mergeRows(existing: LiveDocumentRow[], incoming: LiveDocumentRow[]): LiveDocumentRow[] {
  const currentPaths = new Set(incoming.map(rowIdentity));
  const merged = existing.filter(
    (row) => (!row.saveOnly && row.status === "retired") || currentPaths.has(rowIdentity(row)),
  );
  const positions = new Map(merged.map((row, index) => [rowIdentity(row), index]));
  const taken = new Set<string>();
  for (const row of incoming) {
    const identity = rowIdentity(row);
    if (taken.has(identity)) continue;
    taken.add(identity);
    const at = positions.get(identity);
    if (at === undefined) {
      positions.set(identity, merged.length);
      merged.push(row);
    } else merged[at] = row;
  }
  return [
    ...merged.filter((row) => row.status !== "retired"),
    ...merged.filter((row) => row.status === "retired"),
  ];
}

function statusLabel(row: LiveDocumentRow): string {
  // The note's editor reads the same states, so the two never disagree.
  const kept =
    row.quarantine === undefined
      ? null
      : keptEditsLabel({
          recovery: row.quarantine,
          ...(row.saveOnly ? { saveOnly: true } : {}),
          ...(row.earlier ? { earlier: true } : {}),
        });
  if (kept !== null) return kept;
  if (row.stopping) return "Stopping";
  if (row.movedTo) return `Moved to ${row.movedTo}`;
  if (row.reason === "document-unavailable") return "File moved or removed";
  if (row.reason === "workspace-changed") return "Workspace changed";
  if (row.reason === "session-host-refused")
    return row.record?.reason === "start-failed" ? "Cannot start" : "Stopped by the server";
  if (row.reason === "session-host-diverged") return "Out of sync with server";
  if (row.reason === "live-document-without-lineage") return "Not started";
  if (row.reason === "live-seed-fidelity-refused") return "Markdown needs changes";
  if (row.reason === "live-document-too-large") return "Too large";
  if (row.reason === "live-edit-unadmitted") return "Edit not applied";
  if (row.reason === "conflict-parent-withheld") return "Cannot resume";
  if (row.reason === "live-history-over-budget") return "History too long";
  if (row.reason === "live-start-failing") return "Cannot start";
  if (row.reason === "note-format-old") return "Old note format";
  switch (row.status) {
    case "ready":
      return row.historyHeld ? historyHeldWords.row : "Live";
    case "preparing":
      return "Starting";
    case "paused":
      return "Paused";
    case "retired":
      // The server released it, and opening it here makes it live again.
      return row.stopped === false ? "Not live" : "Stopped";
    default:
      return "Unavailable";
  }
}

// For the server's operator. The word never shows without the row's sentence above it.
function failureLine(failure: NonNullable<LiveDocumentRow["failure"]>): string {
  return `Server's reason: ${failure.word}, since ${formatShortTime(Date.parse(failure.since))}`;
}

function statusTone(row: LiveDocumentRow): string {
  if (row.quarantine !== undefined && row.quarantine !== "retrying") return "text-warning";
  if (row.status === "ready") return row.historyHeld ? "text-warning" : "text-success";
  if (row.status === "unavailable") return "text-warning";
  return "text-muted";
}

// The server holds a diverged copy until its operator recovers it, so a Stop cannot finish.
function canStop(row: LiveDocumentRow): boolean {
  return (
    !row.saveOnly &&
    (row.status !== "retired" || row.stopping === true) &&
    row.reason !== "session-host-diverged"
  );
}

function canResume(row: LiveDocumentRow): boolean {
  return !row.saveOnly && row.canResume;
}

// Edits the server refused: where they are, and the one way back that always works.
function heldCopyable(row: LiveDocumentRow): boolean {
  return row.reason === "conflict-parent-withheld" && row.status !== "retired" && !row.saveOnly;
}

// The copy is made from the file, which lacks kept edits. Saving a recovery copy
// doesn't clear edits kept on this computer, so the row keeps Make a copy and
// says what it leaves out.
function heldCopyNote(row: LiveDocumentRow): string {
  return row.quarantine === undefined || row.quarantine === "copied"
    ? " A copy of it can go live. If you shared only this file, share the copy too."
    : " A copy of it can go live, but it leaves out your kept edits. Save a recovery copy to keep them. If you shared only this file, share the copy too.";
}

function quarantineNote(row: LiveDocumentRow): string | null {
  if (row.saveOnly && row.quarantine !== "unreadable")
    return row.sessionEnded
      ? "dohc kept your unsent edits after live editing ended. Save a recovery copy to get them back."
      : "dohc kept your unsent edits, but could not write them to your file. Save a recovery copy to get them back.";
  switch (row.quarantine) {
    case "paused":
      if (row.earlier)
        return "The server could not accept your edits. It kept them in an earlier copy of this workspace. Save a recovery copy to get them back.";
      return `The server could not accept your edits. dohc kept them ${row.storedOn === "server" ? "on the server" : "on this computer"}. Save a recovery copy to get them back.`;
    case "copied":
      return "The server could not accept your edits. A recovery copy of them is saved, so the server may now release them.";
    case "retrying":
      return "dohc is sending your kept edits to the server once more.";
    case "stopping":
      return "dohc is waiting for the server to stop live editing. Your unsent edits stay on this computer.";
    case "not-written":
      return "When live editing stopped, dohc kept your unsent edits but could not write them to your file. Save a recovery copy to get them back.";
    case "cannot-write":
      return "When live editing stopped, dohc kept your unsent edits but cannot write them to your file. Save a recovery copy to get them back.";
    case "unreadable":
      return "dohc kept edits on this computer but could not read them.";
    default:
      return null;
  }
}

function busyLabel(work: Work): string {
  switch (work.kind) {
    case "reload":
      return "Loading live pages…";
    case "more":
      return "Loading more live pages…";
    case "stop":
      return `Stopping live editing for ${work.path}…`;
    case "read":
      return `Reading your kept edits for ${work.path}…`;
    default:
      return `Resuming live editing for ${work.path}…`;
  }
}

function failureMessage(work: Work, readFailed: boolean): string {
  if (work.kind === "read" && !readFailed)
    return `dohc could not read the edits it kept for ${work.path}.`;
  if (readFailed || !isMutation(work)) return readFailedMessage;
  return work.kind === "stop"
    ? `dohc could not stop live editing for ${work.path}.`
    : `dohc could not resume live editing for ${work.path}.`;
}

function refusalLabel(row: LiveRefusalRow): string {
  return row.paths[0] ?? "this share";
}

function refusalBusyLabel(work: RefusalWork): string {
  if (work.kind === "retry") return `Retrying live editing for ${work.label}…`;
  if (work.kind === "refresh") return "Loading live pages…";
  return "Loading shares where live editing did not start…";
}

/** A read that covers both lists speaks for the dialog's main list; only an
 * ask that was itself refused names the share it was made for. */
function refusalFailureMessage(work: RefusalWork, retried: boolean): string {
  if (work.kind === "page") return refusalsReadFailedMessage;
  if (retried || work.kind === "refresh") return readFailedMessage;
  return `dohc could not retry live editing for ${work.label}.`;
}

/** Copy known diagnostics without forwarding arbitrary server text. */
function refusalDetails(row: LiveRefusalRow, workspaceId: string): string {
  return errorDetails([
    ["Live editing", REFUSAL_SENTENCE],
    ["Detail", refusalReason(row)],
    ["Reason code", Object.hasOwn(REFUSAL_REASONS, row.code) ? row.code : "unknown"],
    [
      "Server detail",
      SAFE_REFUSAL_MESSAGES.has(row.message) ? row.message : "No safe server detail available.",
    ],
    ["Files", row.paths.join(", ")],
    ["Workspace id", workspaceId],
    ["Time", new Date().toISOString()],
  ]);
}

export function LiveDocumentsDialog({
  workspaceId,
  load,
  stop,
  resume,
  loadRefusals,
  retryRefusal,
  onClose,
  onError,
  onStopped,
  onStopPending,
  stopRunning,
  stopsFinished,
  reveal,
  saveRecoveryCopy,
  readKeptEdits,
  makeCopy,
  setAside = [],
}: LiveDocumentsDialogProps) {
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const listRef = useRef<HTMLUListElement | null>(null);
  // The row a notice asked for, revealed once per opening.
  const revealed = useRef<string | null>(null);
  const revealPage = useRef<string | null>(null);
  const [busy, setBusy] = useState<Work | null>(null);
  const [pendingStops, setPendingStops] = useState<ReadonlyMap<string, LiveStopRefusal>>(
    () => new Map(),
  );
  const focusStopRetry = useRef<string | null>(null);
  const [savingCopies, setSavingCopies] = useState<ReadonlySet<string>>(() => new Set());
  // The held row whose copy is being made, as `${workspaceId}\n${path}`.
  const [copying, setCopying] = useState<string | null>(null);
  const [shownWorkspaceId, setShownWorkspaceId] = useState(workspaceId);
  const request = useRequestSequence([workspaceId]);
  const running = useRef(false);
  // The opening's own first read shows every Stop that finished before it.
  const shownStopsFinished = useRef(stopsFinished);
  const pendingRetry = useRef<(() => boolean) | null>(null);
  // Bumped whenever the list is replaced or a document changes, so a retry can
  // tell "the failure the user is looking at" from one they have overtaken.
  const operation = useRef(0);
  const scope = useRef<Scope>({ live: true });
  // Refused shares read on the same scope, one page at a time.
  const [refusalState, setRefusalState] = useState<RefusalState>({ kind: "loading" });
  const [refusalBusy, setRefusalBusy] = useState<RefusalWork | null>(null);
  const refusalRequest = useRequestSequence([workspaceId]);
  const refusalRunning = useRef(false);
  const refusalPendingRetry = useRef<(() => boolean) | null>(null);
  // The cursor the page on screen was read with, so a retry refreshes that
  // page rather than jumping back to the first one.
  const refusalCursor = useRef<string | undefined>(undefined);

  // Reset while rendering, not in an effect: the next workspace must never
  // show the previous workspace's rows, not even for one frame.
  if (shownWorkspaceId !== workspaceId) {
    scope.current.live = false;
    scope.current = { live: true };
    running.current = false;
    pendingRetry.current = null;
    refusalRunning.current = false;
    refusalPendingRetry.current = null;
    refusalCursor.current = undefined;
    setShownWorkspaceId(workspaceId);
    setState({ kind: "loading" });
    setBusy(null);
    setPendingStops(new Map());
    focusStopRetry.current = null;
    setRefusalState({ kind: "loading" });
    setRefusalBusy(null);
  }

  // Drain both queues; a busy retry waits for the current operation.
  function drainRetries(): void {
    const documentRetry = pendingRetry.current;
    pendingRetry.current = null;
    documentRetry?.();
    const refusalRetry = refusalPendingRetry.current;
    refusalPendingRetry.current = null;
    refusalRetry?.();
  }

  // Kept by the shell until an opening uses its answer, so a reopened dialog can show it.
  function holdStop(
    work: Extract<Work, { kind: "stop" }>,
    startedIn: Scope,
    row: LiveDocumentRow | undefined,
  ): LiveDocumentStopRunning {
    const answer = work.again
      ? stop(workspaceId, work.path, work.objectId, work.again)
      : stop(workspaceId, work.path, work.objectId);
    const held: LiveDocumentStopRunning = {
      workspaceId,
      path: work.path,
      objectId: work.objectId,
      ...(work.again ? { again: work.again } : {}),
      ...(row ? { row } : {}),
      answer,
      shownIn: startedIn,
    };
    if (stopRunning) stopRunning.current = held;
    return held;
  }

  /** With `earlier`, the work waits for a Stop an earlier opening asked for. */
  function perform(work: Work, earlier?: LiveDocumentStopRunning): void {
    // Synchronous, so a second click in the same tick cannot start a second
    // request before React re-renders the disabled buttons.
    if (running.current || !scope.current.live) return;
    running.current = true;
    const startedIn = scope.current;
    const token = request.next();
    const isCurrent = () => startedIn.live && request.isCurrent(token);
    // A "more" read extends the list it was started from, so it does not
    // change the context a pending retry was offered for.
    const startedOperation = work.kind === "more" ? operation.current : ++operation.current;
    setBusy(work);

    void (async () => {
      let mutated = false;
      // Only the latest opening that shows a Stop shows or reports its answer.
      let held: LiveDocumentStopRunning | null = null;
      const shows = () => held === null || held.shownIn === startedIn;
      // This opening shows or reports the answer, so no later opening takes it over.
      const answered = () => {
        if (held !== null && stopRunning?.current === held) stopRunning.current = null;
      };
      const stoppedRow = (rows?: LiveDocumentRow[]) =>
        work.kind === "stop"
          ? rows?.find((row) => !row.saveOnly && row.objectId === work.objectId)
          : undefined;
      let listRows = state.kind === "ready" ? state.rows : undefined;
      let listed = true;
      try {
        if (work.kind === "stop") {
          held = earlier ?? holdStop(work, startedIn, stoppedRow(listRows));
          held.shownIn = startedIn;
          if (earlier) {
            // The rows show the Stop until its answer. Only the first page is
            // read, so a Stop from a later page answers as if the list were closed.
            const shown = await load(workspaceId).catch(() => null);
            listRows = shown?.documents;
            listed = stoppedRow(listRows) !== undefined;
            if (isCurrent())
              setState(
                shown
                  ? {
                      kind: "ready",
                      rows: mergeRows([], shown.documents),
                      nextCursor: shown.nextCursor,
                    }
                  : { kind: "unknown" },
              );
          }
          const { keptEdits } = await held.answer;
          if (!shows()) return;
          answered();
          if (!isCurrent()) return;
          mutated = true;
          setPendingStops((previous) => {
            const next = new Map(previous);
            next.delete(work.objectId);
            return next;
          });
          if (keptEdits !== "none") onStopped?.(work.path, keptEdits);
        } else if (work.kind === "resume") {
          await resume(workspaceId, work.path);
          if (!isCurrent()) return;
          mutated = true;
        } else if (work.kind === "read" && readKeptEdits) {
          await readKeptEdits(workspaceId, work.objectId, work.incident);
          if (!isCurrent()) return;
          mutated = true;
        }
        const cursor = work.kind === "more" ? work.cursor : undefined;
        const page = await load(workspaceId, cursor);
        if (!isCurrent()) return;
        setPendingStops(new Map());
        setState((previous) => ({
          kind: "ready",
          rows: mergeRows(
            cursor !== undefined && previous.kind === "ready" ? previous.rows : [],
            page.documents,
          ),
          nextCursor: page.nextCursor,
        }));
      } catch (error) {
        const refusal = work.kind === "stop" ? readLiveStopRefusal(error) : null;
        if (!shows()) return;
        answered();
        if (work.kind === "stop" && refusal) {
          // Without its row, this opening cannot show the answer either.
          if (!isCurrent() || !listed) {
            onStopPending?.(
              workspaceId,
              work.path,
              work.objectId,
              liveStopRefusalForRow(refusal, stoppedRow(listRows) ?? earlier?.row),
            );
            return;
          }
          focusStopRetry.current = work.objectId;
          setPendingStops((previous) => new Map(previous).set(work.objectId, refusal));
          return;
        }
        // A server-only document's Stop the server isn't ready for gets the
        // relay's restore-in-progress words, without its code.
        const notReady =
          work.kind === "stop" && String(error).includes("Stop live editing is waiting.");
        const waits = work.kind === "stop" && (notReady || isLiveStopWaiting(error));
        // A Stop that waits is reported after this opening closes too, as a refused one is.
        // The shell drops a report from a workspace that is no longer open.
        if (!isCurrent() && !waits) return;
        // Only a failed read leaves the list unproven. A refused action and a
        // failed "more" both keep the rows the last successful read proved.
        if (work.kind === "reload" || mutated) setState({ kind: "unknown" });
        const retry = (): boolean => {
          if (!startedIn.live) return false;
          if (running.current) {
            pendingRetry.current = retry;
            return true;
          }
          const overtaken = operation.current !== startedOperation;
          perform(overtaken || mutated ? { kind: "reload" } : work);
          return true;
        };
        if (work.kind === "stop" && waits) {
          onError(notReady ? LIVE_STOP_SERVER_NOT_READY : LIVE_STOP_WAITING, error, retry, {
            title: notReady
              ? `Live editing did not stop for ${work.path}`
              : `Stopping live editing for ${work.path}`,
            objectId: work.objectId,
          });
        } else onError(failureMessage(work, mutated), error, retry);
      } finally {
        if (isCurrent()) {
          running.current = false;
          setBusy(null);
          drainRetries();
        }
      }
    })();
  }

  function performRefusals(work: RefusalWork): void {
    // Enrollment and refresh share both request gates and paint atomically.
    const both = work.kind !== "page";
    if (refusalRunning.current || !scope.current.live) return;
    if (both && running.current) return;
    refusalRunning.current = true;
    const startedIn = scope.current;
    const refusalToken = refusalRequest.next();
    const documentToken = both ? request.next() : null;
    if (both) {
      running.current = true;
      // The document list is about to be replaced: a queued retry for it is
      // overtaken and reloads instead of replaying its action.
      operation.current += 1;
    }
    const isCurrent = () =>
      startedIn.live &&
      refusalRequest.isCurrent(refusalToken) &&
      (documentToken === null || request.isCurrent(documentToken));
    // A page read names its own cursor; the others refresh the page on screen.
    const cursor = work.kind === "page" ? work.cursor : refusalCursor.current;
    setRefusalBusy(work);

    void (async () => {
      let retried = false;
      try {
        if (work.kind === "retry") {
          await retryRefusal(workspaceId, work.shareId);
          if (!isCurrent()) return;
          retried = true;
        }
        const [documents, page] = await Promise.all([
          both ? load(workspaceId, undefined) : null,
          loadRefusals(workspaceId, cursor),
        ]);
        if (!isCurrent()) return;
        refusalCursor.current = cursor;
        if (documents) {
          setPendingStops(new Map());
          setState({
            kind: "ready",
            rows: mergeRows([], documents.documents),
            nextCursor: documents.nextCursor,
          });
        }
        // The page replaces what was on screen, and its cursor is the only
        // word on whether more exist: an empty page can still have a next one.
        setRefusalState({ kind: "ready", rows: page.refusals, nextCursor: page.nextCursor });
      } catch (error) {
        if (!isCurrent()) return;
        // A refused ask leaves both lists as they were; a failed read leaves
        // what it was reading unproven.
        if (work.kind !== "retry" || retried) {
          setRefusalState({ kind: "unknown" });
          if (both) setState({ kind: "unknown" });
        }
        const retry = (): boolean => {
          if (!startedIn.live) return false;
          if (refusalRunning.current || running.current) {
            refusalPendingRetry.current = retry;
            return true;
          }
          // The share was already asked, so only the reads are left to repeat.
          performRefusals(retried ? { kind: "refresh" } : work);
          return true;
        };
        onError(refusalFailureMessage(work, retried), error, retry);
      } finally {
        if (isCurrent()) {
          refusalRunning.current = false;
          if (both) running.current = false;
          setRefusalBusy(null);
          drainRetries();
        }
      }
    })();
  }

  useEffect(() => {
    scope.current = { live: true };
    running.current = false;
    pendingRetry.current = null;
    refusalRunning.current = false;
    refusalPendingRetry.current = null;
    refusalCursor.current = undefined;
    const earlier = stopRunning?.current;
    if (earlier?.workspaceId === workspaceId) {
      perform(
        {
          kind: "stop",
          path: earlier.path,
          objectId: earlier.objectId,
          ...(earlier.again ? { again: earlier.again } : {}),
        },
        earlier,
      );
    } else perform({ kind: "reload" });
    // One page of refusals on open; every later page is asked for by hand.
    performRefusals({ kind: "page" });
    return () => {
      scope.current.live = false;
    };
  }, [workspaceId]);

  useEffect(() => {
    if (stopsFinished === shownStopsFinished.current) return;
    shownStopsFinished.current = stopsFinished;
    const reload = (): boolean => {
      if (running.current) pendingRetry.current ??= reload;
      else perform({ kind: "reload" });
      return true;
    };
    reload();
  }, [stopsFinished]);

  useLayoutEffect(() => {
    if (busy !== null || focusStopRetry.current === null) return;
    const row = [
      ...(listRef.current?.querySelectorAll<HTMLElement>("[data-live-document-object-id]") ?? []),
    ].find(
      (element) =>
        element.dataset.liveDocumentObjectId === focusStopRetry.current &&
        element.dataset.liveDocumentSaveOnly === undefined,
    );
    row
      ?.querySelector<HTMLElement>("[data-live-document-pending-action]")
      ?.focus({ preventScroll: true });
    focusStopRetry.current = null;
  }, [pendingStops, busy]);

  useEffect(() => {
    if (
      state.kind !== "ready" ||
      reveal === undefined ||
      revealed.current === `${workspaceId}\n${reveal}`
    )
      return;
    const matching = [
      ...(listRef.current?.querySelectorAll<HTMLElement>("[data-live-document-path]") ?? []),
    ].filter((element) => element.dataset.liveDocumentPath === reveal);
    const row =
      matching.find((element) => element.dataset.liveDocumentSaveOnly !== undefined) ?? matching[0];
    if (!row) {
      // Each page once: a failed read reports itself and waits for its Try again.
      const page = `${workspaceId}\n${reveal}\n${state.nextCursor}`;
      if (state.nextCursor !== null && busy === null && revealPage.current !== page) {
        revealPage.current = page;
        perform({ kind: "more", cursor: state.nextCursor });
      }
      return;
    }
    revealed.current = `${workspaceId}\n${reveal}`;
    row.scrollIntoView?.({ block: "nearest" });
    (row.querySelector<HTMLElement>("[data-live-document-stop]") ?? row).focus({
      preventScroll: true,
    });
  }, [state, busy, reveal, workspaceId]);

  function close(): void {
    scope.current.live = false;
    pendingRetry.current = null;
    refusalPendingRetry.current = null;
    request.next();
    refusalRequest.next();
    onClose();
  }

  const nextCursor = state.kind === "ready" ? state.nextCursor : null;
  // Without the server's list, edits a restore set aside still show: only this
  // computer keeps them, and only their recovery copy can return them.
  const rows = state.kind === "ready" ? state.rows : state.kind === "unknown" ? setAside : [];
  const refusalRows = refusalState.kind === "ready" ? refusalState.rows : [];
  const refusalNextCursor = refusalState.kind === "ready" ? refusalState.nextCursor : null;
  // A proven-empty last page keeps the section out of the dialog.
  const refusalsShown =
    refusalState.kind === "unknown" ||
    refusalRows.length > 0 ||
    refusalNextCursor !== null ||
    (refusalState.kind === "ready" && refusalCursor.current !== undefined);
  // An enrollment retry owns the document list too, so its controls rest.
  const listBusy = busy !== null || (refusalBusy !== null && refusalBusy.kind !== "page");
  const statusText = busy ? busyLabel(busy) : refusalBusy ? refusalBusyLabel(refusalBusy) : "";

  return (
    <Overlay
      onClose={close}
      panelProps={{
        role: "dialog",
        "aria-modal": true,
        "aria-labelledby": "live-documents-title",
        "data-testid": "live-documents-dialog",
        // Account for the overlay's 96px top and 16px bottom insets.
        className:
          "dohc-elevated dohc-pop-in max-h-[calc(100vh-112px)] w-[min(560px,calc(100vw-32px))] overflow-y-auto rounded-xl border border-line bg-panel p-5",
      }}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id="live-documents-title" className="m-0 text-base font-semibold text-ink">
            Live documents
          </h2>
          <p className="mt-1 text-[13px] text-muted">
            Manage live editing for pages in this workspace. Stopping keeps the file, its History,
            and share access.
          </p>
        </div>
        <SecondaryButton
          size="compact"
          disabled={listBusy || refusalBusy !== null}
          data-testid="live-documents-reload"
          onClick={() => {
            perform({ kind: "reload" });
            // Back to the first page: Reload means "what is true now".
            performRefusals({ kind: "page" });
          }}
        >
          Reload
        </SecondaryButton>
      </div>

      {/* One live region for the dialog, so two announcements never overlap.
          Before the first page, lines stand in for the list and its words
          are for a screen reader; a Reload keeps the list and says so. */}
      <p role="status" aria-live="polite" className="mt-3 h-4 truncate text-[12px] text-muted">
        {state.kind === "loading" || busy?.kind === "stop" ? (
          <span className="sr-only">{statusText}</span>
        ) : (
          statusText
        )}
      </p>
      {state.kind === "loading" ? <PendingState className="py-2" /> : null}

      {state.kind === "unknown" ? (
        <p className={`${rows.length ? "pb-2" : "py-6"} text-[13px] text-muted`}>
          {rows.length
            ? "dohc could not load the server's list. These edits are kept on this computer."
            : "This list is out of date. Reload to check this workspace's live pages."}
        </p>
      ) : null}

      {rows.length || state.kind === "ready" ? (
        rows.length ? (
          <ul
            ref={listRef}
            aria-busy={listBusy}
            aria-label="Live documents"
            className="divide-y divide-line border-y border-line"
          >
            {rows.map((row) => (
              <li
                key={rowIdentity(row)}
                data-testid={`live-document-row-${row.path}${row.saveOnly ? `-${row.incident}` : ""}`}
                data-live-document-path={row.path}
                data-live-document-object-id={row.objectId}
                data-live-document-save-only={row.saveOnly ? "" : undefined}
                aria-current={row.path === reveal ? "true" : undefined}
                tabIndex={-1}
                className={`dohc-focus-row flex flex-wrap items-center gap-3 rounded-md py-2 ${
                  row.path === reveal ? "-mx-2 border-transparent bg-selected px-2" : ""
                }`}
              >
                <span
                  title={row.path}
                  className="min-w-0 basis-full truncate text-[12px] text-ink sm:flex-1 sm:basis-0"
                >
                  {row.path}
                </span>
                <span className={`shrink-0 text-[12px] ${statusTone(row)}`}>
                  {statusLabel(row)}
                </span>
                {(
                  pendingStops.has(row.objectId) && !row.saveOnly
                    ? liveStopOffersResume(pendingStops.get(row.objectId)!, row)
                    : canResume(row)
                ) ? (
                  <SecondaryButton
                    size="compact"
                    className="shrink-0"
                    disabled={listBusy}
                    data-live-document-pending-action={
                      pendingStops.has(row.objectId) ? "" : undefined
                    }
                    aria-label={`Resume live editing for ${row.movedTo ?? row.path}`}
                    onClick={() => perform({ kind: "resume", path: row.movedTo ?? row.path })}
                  >
                    Resume live editing
                  </SecondaryButton>
                ) : null}
                {canStop(row) &&
                (!pendingStops.has(row.objectId) ||
                  liveStopAction(pendingStops.get(row.objectId)!, row) === "retry") ? (
                  <SecondaryButton
                    size="compact"
                    className="shrink-0"
                    disabled={listBusy}
                    data-live-document-stop=""
                    data-live-document-pending-action={
                      pendingStops.has(row.objectId) ? "" : undefined
                    }
                    aria-label={`${pendingStops.has(row.objectId) ? "Try again to stop" : "Stop"} live editing for ${row.path}`}
                    onClick={() =>
                      perform({
                        kind: "stop",
                        path: row.path,
                        objectId: row.objectId,
                        ...(row.stopping
                          ? { again: { objectId: row.objectId, recovery: "stopping" } }
                          : {}),
                      })
                    }
                  >
                    {pendingStops.has(row.objectId) ? "Try again" : "Stop live editing"}
                  </SecondaryButton>
                ) : null}
                {/* The Stop runs again for the row's document, and writes the file it could not before. */}
                {row.quarantine === "not-written" && !pendingStops.has(row.objectId) ? (
                  <SecondaryButton
                    size="compact"
                    className="shrink-0"
                    disabled={listBusy}
                    data-live-document-stop=""
                    aria-label={`Try again to write your kept edits to ${row.path}`}
                    onClick={() =>
                      perform({
                        kind: "stop",
                        path: row.path,
                        objectId: row.objectId,
                        again: { objectId: row.objectId, recovery: "not-written" },
                      })
                    }
                  >
                    Try again
                  </SecondaryButton>
                ) : null}
                {row.quarantine === "unreadable" &&
                readKeptEdits &&
                !pendingStops.has(row.objectId) ? (
                  <SecondaryButton
                    size="compact"
                    className="shrink-0"
                    disabled={listBusy}
                    aria-label={`Try again to read your kept edits for ${row.path}`}
                    onClick={() => {
                      if (row.incident !== undefined)
                        perform({
                          kind: "read",
                          path: row.path,
                          objectId: row.objectId,
                          incident: row.incident,
                        });
                    }}
                  >
                    Try again
                  </SecondaryButton>
                ) : null}
                {/* Save needs the queue head dohc could not read. */}
                {row.quarantine !== undefined &&
                saveRecoveryCopy &&
                (!pendingStops.has(row.objectId) ||
                  row.saveOnly ||
                  (!row.canResume && pendingStops.get(row.objectId)?.code === "edits-pending")) ? (
                  <SecondaryButton
                    size="compact"
                    className="shrink-0"
                    disabled={
                      (busy?.kind === "stop" && busy.objectId === row.objectId && !row.saveOnly) ||
                      row.quarantine === "unreadable" ||
                      savingCopies.has(`${workspaceId}\n${rowIdentity(row)}`)
                    }
                    aria-busy={savingCopies.has(`${workspaceId}\n${rowIdentity(row)}`) || undefined}
                    aria-label={`Save recovery copy of ${row.path}`}
                    onClick={() => {
                      const key = `${workspaceId}\n${rowIdentity(row)}`;
                      setSavingCopies((saving) => new Set(saving).add(key));
                      void saveRecoveryCopy(workspaceId, row.path, row.incident).finally(() =>
                        setSavingCopies((saving) => {
                          const next = new Set(saving);
                          next.delete(key);
                          return next;
                        }),
                      );
                    }}
                  >
                    {/* The server first prepares the earlier copy of the workspace that holds these edits. */}
                    {row.earlier && savingCopies.has(`${workspaceId}\n${rowIdentity(row)}`)
                      ? "Preparing recovery copy…"
                      : "Save recovery copy"}
                  </SecondaryButton>
                ) : null}
                {/* A held file can't go live again, but a copy of it can once it is opened. */}
                {heldCopyable(row) && makeCopy && !pendingStops.has(row.objectId) ? (
                  <SecondaryButton
                    size="compact"
                    className="shrink-0"
                    // One copy at a time: a second would queue behind it and make another file.
                    disabled={
                      (busy?.kind === "stop" && busy.objectId === row.objectId) || copying !== null
                    }
                    aria-busy={copying === `${workspaceId}\n${row.path}` || undefined}
                    aria-label={`Make a copy of ${row.path}`}
                    onClick={() => {
                      const key = `${workspaceId}\n${row.path}`;
                      setCopying(key);
                      void makeCopy(workspaceId, row.path).finally(() =>
                        setCopying((current) => (current === key ? null : current)),
                      );
                    }}
                  >
                    {copying === `${workspaceId}\n${row.path}` ? "Making a copy…" : "Make a copy"}
                  </SecondaryButton>
                ) : null}
                {/* A Resume alone fails again until dohc has opened the document once. */}
                {row.reason === "live-document-without-lineage" &&
                !pendingStops.has(row.objectId) &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    Open this page once in dohc so it can sync live, then resume live editing.
                  </p>
                ) : null}
                {row.reason === "live-seed-fidelity-refused" &&
                !row.stopping &&
                !pendingStops.has(row.objectId) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    Live editing would change this file's Markdown. The file is unchanged. Edit the
                    Markdown to try again, or choose Resume live editing.
                  </p>
                ) : null}
                {row.reason === "live-document-too-large" ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    This page is larger than 256 KB, so it cannot be edited live. Make it smaller or
                    split it, then open it in dohc.
                  </p>
                ) : null}
                {/* A Resume retries the edit. One that would remove live work stays held. A Stop waiting here has its own note. */}
                {row.reason === "live-edit-unadmitted" &&
                !row.stopping &&
                !pendingStops.has(row.objectId) &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    The server could not apply an edit to this page. Resume live editing to try
                    again.
                  </p>
                ) : null}
                {row.reason === "conflict-parent-withheld" &&
                (!pendingStops.has(row.objectId) ||
                  pendingStops.get(row.objectId)?.code === "edits-pending") ? (
                  <p
                    tabIndex={-1}
                    data-live-document-pending-action={
                      pendingStops.has(row.objectId) ? "" : undefined
                    }
                    className="m-0 basis-full text-[12px] text-muted"
                  >
                    {pendingStops.has(row.objectId) ? "Live editing did not stop. " : ""}A conflict
                    in this file was resolved, so live editing cannot resume for it. People with the
                    link can still read the last shared version.{" "}
                    {row.status === "retired"
                      ? "You can keep editing it in dohc, but your edits will not reach them."
                      : "You can keep editing it in dohc, but your edits may not reach them."}
                    {makeCopy && heldCopyable(row) && !pendingStops.has(row.objectId)
                      ? heldCopyNote(row)
                      : ""}
                  </p>
                ) : null}
                {/* Resume tries again now. Some histories never start, and an older server doesn't try again by itself, so the words promise no more. */}
                {row.reason === "live-history-over-budget" &&
                !pendingStops.has(row.objectId) &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    This page's edit history is too long for the server to check, so live editing
                    cannot start. Your edits in dohc still sync, but others cannot edit it live.
                    Resume live editing to try again.
                  </p>
                ) : null}
                {row.reason === "note-format-old" &&
                !pendingStops.has(row.objectId) &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    This page uses an old note format. dohc rebuilds it the next time you open it.
                  </p>
                ) : null}
                {/* The server keeps trying it. Resume tries now, and Stop ends live editing for it. */}
                {row.reason === "live-start-failing" &&
                !pendingStops.has(row.objectId) &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    The server could not start live editing for this page and keeps trying. Your
                    edits in dohc still sync, but others cannot edit it live until it starts.
                  </p>
                ) : null}
                {/* Any reason the server words this way, under its row's own sentence. */}
                {row.failure &&
                !pendingStops.has(row.objectId) &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId) ? (
                  <div className="flex basis-full items-start gap-2">
                    <p className="m-0 text-[12px] text-muted">{failureLine(row.failure)}</p>
                    <CopyButton
                      iconOnly
                      label="Copy the server's reason"
                      getText={() => failureLine(row.failure!)}
                    />
                  </div>
                ) : null}
                {/* Resume and Stop can't help here, so the row offers neither. */}
                {row.reason === "session-host-diverged" &&
                !pendingStops.has(row.objectId) &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    The server's copy of this workspace is out of sync. Contact the server's
                    operator.
                  </p>
                ) : null}
                {busy?.kind === "stop" && busy.objectId === row.objectId && !row.saveOnly ? (
                  <p className="m-0 basis-full text-[12px] text-muted">Stopping live editing…</p>
                ) : pendingStops.has(row.objectId) &&
                  !row.saveOnly &&
                  !(
                    row.reason === "conflict-parent-withheld" &&
                    pendingStops.get(row.objectId)?.code === "edits-pending"
                  ) ? (
                  <div className="flex basis-full items-start gap-2">
                    <p
                      tabIndex={-1}
                      data-live-document-pending-action={
                        liveStopAction(pendingStops.get(row.objectId)!, row) === "none"
                          ? ""
                          : undefined
                      }
                      className="m-0 flex-1 text-[12px] text-muted"
                    >
                      {liveStopOffersResume(pendingStops.get(row.objectId)!, row)
                        ? LIVE_STOP_EDITS_PENDING_RESUME
                        : liveStopMessage(pendingStops.get(row.objectId)!, row)}
                    </p>
                    {pendingStops.get(row.objectId)?.sessionHost ? (
                      <CopyButton
                        iconOnly
                        label="Copy error details"
                        getText={() =>
                          errorDetails([
                            [
                              "Live editing",
                              liveStopOffersResume(pendingStops.get(row.objectId)!, row)
                                ? LIVE_STOP_EDITS_PENDING_RESUME
                                : liveStopMessage(pendingStops.get(row.objectId)!, row),
                            ],
                            ["File", row.path],
                            ["Server", pendingStops.get(row.objectId)?.sessionHost],
                          ])
                        }
                      />
                    ) : null}
                  </div>
                ) : null}
                {quarantineNote(row) !== null &&
                !(busy?.kind === "stop" && busy.objectId === row.objectId && !row.saveOnly) &&
                (!pendingStops.has(row.objectId) ||
                  (!row.canResume &&
                    row.quarantine !== "unreadable" &&
                    pendingStops.get(row.objectId)?.code === "edits-pending")) ? (
                  <p className="m-0 basis-full text-[12px] text-muted">{quarantineNote(row)}</p>
                ) : !pendingStops.has(row.objectId) &&
                  !(busy?.kind === "stop" && busy.objectId === row.objectId && !row.saveOnly) &&
                  row.stopping ? (
                  <p className="m-0 basis-full text-[12px] text-muted">
                    Live editing stopped on the server. dohc finishes stopping it on this computer
                    when it gets the server's last edits.
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <div className="flex py-10">
            <EmptyState title="No pages have live editing in this workspace." />
          </div>
        )
      ) : null}

      {/* Its own section: these shares are not editing live, so they must
          never read as rows of the list above. */}
      {refusalsShown ? (
        <section data-testid="live-refusals" className="mt-5">
          <h3 className="m-0 text-[13px] font-semibold text-ink">
            Shares where live editing did not start
          </h3>
          {refusalState.kind === "unknown" ? (
            <p className="mt-2 text-[13px] text-muted">
              This list is out of date. Reload to check these shares again.
            </p>
          ) : refusalRows.length === 0 ? (
            <p className="mt-2 text-[13px] text-muted">
              {refusalNextCursor !== null
                ? "No affected shares on this list. Open the next page to check more."
                : "No affected shares on this list. Reload to return to the start."}
            </p>
          ) : (
            <ul
              aria-busy={refusalBusy !== null}
              aria-label="Shares where live editing did not start"
              className="mt-2 divide-y divide-line border-y border-line"
            >
              {refusalRows.map((row) => (
                <li
                  key={row.shareId}
                  data-testid={`live-refusal-row-${row.shareId}`}
                  className="flex flex-wrap items-start gap-3 py-2"
                >
                  <div className="min-w-0 flex-1 basis-full sm:basis-0">
                    <p className="m-0 text-[12px] text-ink">{REFUSAL_SENTENCE}</p>
                    <p className="mb-1 mt-1 text-[12px] text-muted">{refusalReason(row)}</p>
                    {row.paths.slice(0, REFUSAL_PATHS_SHOWN).map((path) => (
                      <p key={path} title={path} className="m-0 truncate text-[12px] text-muted">
                        {path}
                      </p>
                    ))}
                    {row.paths.length > REFUSAL_PATHS_SHOWN ? (
                      <p className="m-0 text-[12px] text-subtle">
                        {`and ${row.paths.length - REFUSAL_PATHS_SHOWN} more ${
                          row.paths.length - REFUSAL_PATHS_SHOWN === 1 ? "file" : "files"
                        }`}
                      </p>
                    ) : null}
                  </div>
                  <SecondaryButton
                    size="compact"
                    className="shrink-0"
                    disabled={listBusy || refusalBusy !== null}
                    aria-label={`Retry live editing for ${refusalLabel(row)}`}
                    onClick={() =>
                      performRefusals({
                        kind: "retry",
                        shareId: row.shareId,
                        label: refusalLabel(row),
                      })
                    }
                  >
                    Try again
                  </SecondaryButton>
                  <CopyButton
                    iconOnly
                    pinName
                    label={`Copy details for ${refusalLabel(row)}`}
                    testId={`live-refusal-copy-${row.shareId}`}
                    getText={() => refusalDetails(row, workspaceId)}
                  />
                </li>
              ))}
            </ul>
          )}
          {refusalNextCursor !== null ? (
            <div className="mt-3 flex">
              <SecondaryButton
                disabled={refusalBusy !== null}
                data-testid="live-refusals-more"
                aria-label="Next page of shares where live editing did not start"
                onClick={() => performRefusals({ kind: "page", cursor: refusalNextCursor })}
              >
                Next page
              </SecondaryButton>
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="mt-4 flex items-center justify-end gap-2">
        {nextCursor !== null ? (
          <SecondaryButton
            className="mr-auto"
            disabled={listBusy}
            data-testid="live-documents-more"
            onClick={() => perform({ kind: "more", cursor: nextCursor })}
          >
            Load more
          </SecondaryButton>
        ) : null}
        <SecondaryButton onClick={close}>Close</SecondaryButton>
      </div>
    </Overlay>
  );
}
