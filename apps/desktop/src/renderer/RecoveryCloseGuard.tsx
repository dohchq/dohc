import { Power, RefreshCw, RotateCw, X, type LucideIcon } from "lucide-react";
import { hasPendingYDocDeliveries, settleYDocDeliveries } from "./pendingYDocDeliveries";
import {
  hasPendingEditorDrafts,
  onPendingEditorDraftSettled,
  settlePendingEditorDrafts,
} from "./pendingEditorDrafts";
import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import type { UpdateActionResult } from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { hasUnsentSharedMoves, settleSharedMoves } from "./canvas/unsentSharedMoves";
import {
  COLLECTION_WRITE_STALL_MS,
  collectionFieldWritesAtRisk,
  subscribeToCollectionFieldWrites,
} from "./collections/recordFieldWrites";
import { Overlay } from "./Overlay";
import { atRiskOrphanedDraftIds, useAllOrphanedDrafts } from "./orphanedDrafts";
import { RecoveryList } from "./RecoveryList";
import { subscribeToTableChanges, tableChangesAtRisk } from "./transactionalWriteQueue";
import { parkedWork, startListAccount, useListAccount } from "./listAccount";
import {
  pausePendingSends,
  pendingSendsAtRisk,
  subscribeToPendingSends,
} from "./workbench/pendingSends";
import { CopyButton } from "./ui/CopyButton";
import { DangerButton, SecondaryButton } from "./ui/controls";
import {
  ConfirmActions,
  ConfirmationCard,
  ConfirmationHead,
  confirmPanel,
} from "./ui/ConfirmDialog";

type UnloadKind = "close" | "reload" | "update" | "quit";

// The warning dialog's copy, one row per unload kind so the title, body, and
// confirm button can never name different actions. "update" reads as Restart
// because Restart is the action the user clicked.
const UNLOAD_COPY: Record<
  UnloadKind,
  { title: string; verb: string; confirm: string; icon: LucideIcon }
> = {
  close: { title: "Close", verb: "closes", confirm: "Close anyway", icon: X },
  reload: { title: "Reload", verb: "reloads", confirm: "Reload anyway", icon: RefreshCw },
  update: { title: "Restart", verb: "restarts", confirm: "Restart anyway", icon: RotateCw },
  quit: { title: "Quit", verb: "quits", confirm: "Quit anyway", icon: Power },
};

// The guard cannot tell one unload's beforeunload from another's, but the
// user asked for a specific action by name — confirming must resume that
// action, never swap it for a plain exit. In-app
// reloads route through here so the guard knows what it blocked: one slot,
// consumed by the next beforeunload, cleared when the request itself fails
// without unloading. Quits are decided before they start (main asks), and
// update installs are decided before quitAndInstall is ever called — neither
// uses this slot.
type PendingUnload = {
  kind: "reload" | "update" | "quit";
  // Re-runs the blocked action. Resolves true when the action was accepted
  // and an unload should follow, false when it failed without unloading —
  // the guard re-arms itself on false.
  resume: () => Promise<boolean>;
};
let pendingUnload: PendingUnload | null = null;
let exitRequest = 0;

// The mounted guard registers its dialog opener here so the decide-first
// paths (update install) can warn without triggering the destructive call.
let openRecoveryWarning:
  | ((warning: { kind: UnloadKind; resume: () => Promise<boolean>; round?: number }) => void)
  | null = null;

// Update buttons showing a restart under way. A person going back on a
// restart, in this window or another, ends it, and the button offers it
// again.
const restartStoppedListeners = new Set<() => void>();
export function onRestartStopped(listener: () => void): () => void {
  restartStoppedListeners.add(listener);
  return () => {
    restartStoppedListeners.delete(listener);
  };
}

// The exit round this window is currently answering, so a late reply, a
// dialog confirm, or a Go back speaks for the right round and no other.
let activeRound: { id: number; kind: "quit" | "update" } | null = null;
// The round whose exit this window is waiting to see through: the one that
// proceeded last. A retraction for it drops the claimed intent.
let proceededRound: { id: number; kind: "quit" | "update" } | null = null;
// The proceeded round whose exit a veto here stopped. Going back on any
// warning in this window takes that exit back, even after a later unload
// attempt replaced the warning that named it.
let heldRound: number | null = null;
// The exit request the last round's arrival became. An install started
// here at `request - 1` is still current when the only thing that happened
// since is its own round asking, whether or not that round has proceeded.
let roundRequest: { request: number; kind: "quit" | "update" } | null = null;

function isOwnRoundRequest(request: number): boolean {
  return (
    roundRequest !== null &&
    roundRequest.kind === "update" &&
    roundRequest.request === request + 1 &&
    exitRequest === roundRequest.request
  );
}

function answerRound(roundId: number, decision: "clear" | "hold" | "cancel"): void {
  void bridge()
    .answerExitRound({ roundId, decision })
    .catch(() => undefined);
}

// The round ended without the exit happening: refused or failed staging,
// or a cancellation. Every window drops the intent it claimed for that
// round, and only that; a reload or a newer action keeps its label. Returns
// the exit this window gave up, or null when it held none for the round.
function forgetRoundIntent(roundId: number): "quit" | "update" | null {
  const round =
    activeRound?.id === roundId
      ? activeRound
      : proceededRound?.id === roundId
        ? proceededRound
        : null;
  if (!round) return null;
  if (activeRound === round) activeRound = null;
  if (proceededRound === round) proceededRound = null;
  if (heldRound === roundId) heldRound = null;
  if (pendingUnload?.kind === "update" || pendingUnload?.kind === "quit") {
    pendingUnload = null;
  }
  const draining = pendingWritesDrain?.pending?.kind;
  if (draining === "update" || draining === "quit") pendingWritesDrain = null;
  return round.kind;
}

// Main ends this window's workspace session before it reloads the page, so
// going back at beforeunload would leave a workspace that refuses every
// change. The changes at risk are saved or asked about before the call.
export async function requestGuardedReload(): Promise<void> {
  const request = ++exitRequest;
  if (hasUnsettledWrites()) await settleWritesForExit();
  if (request !== exitRequest) return;
  if (hasUnapprovedRisks() && openRecoveryWarning !== null) {
    openRecoveryWarning({ kind: "reload", resume: resumeReload });
    return;
  }
  await resumeReload();
}

function resumeReload(): Promise<boolean> {
  const attempt: PendingUnload = { kind: "reload", resume: resumeReload };
  pendingUnload = attempt;
  return bridge()
    .reloadRenderer()
    .then(
      () => true,
      () => {
        if (pendingUnload === attempt) pendingUnload = null;
        return false;
      },
    );
}

// Decide before the destructive call: electron-updater's
// quitAndInstall is ONE-SHOT — calling it and then vetoing the quit would
// burn the latch, and no "Restart anyway" could ever restart. So the drafts
// are checked first: on a clear path the install runs at once (main
// pre-approves the quit it starts), and on a blocked path the dialog opens
// instead of the install, whose confirm makes the one and only call.
// Returns null when the dialog took over — the caller's own flow ends there.
export async function requestGuardedUpdateInstall(): Promise<UpdateActionResult | null> {
  const request = ++exitRequest;
  if (hasUnsettledWrites()) await settleWritesForExit();
  if (request !== exitRequest) return null;
  if (!hasUnapprovedRisks() || openRecoveryWarning === null) {
    const result = await beginInstall();
    // The install's own round asks this window too, and that ask is part
    // of this request, not a newer action. Only an action from outside the
    // round makes the result stale.
    if (request !== exitRequest && !isOwnRoundRequest(request)) return null;
    // Another window's recovery dialog went back, or this one's did: a
    // decision the user already made, not an install failure. The callers'
    // own flow ends here with nothing to report.
    if (result.cancelled) return null;
    // Main's boundary re-check refuses the install when a reopen set an edit
    // aside after this renderer's own check. That refusal is a recovery
    // decision, not an install failure. Reported as a failure, the user's
    // Restart click would become a generic error that never mentions the
    // drafts. The dialog path already re-prompts; both paths reach the same
    // state, so both must say the same thing.
    if (!result.accepted && hasUnapprovedRisks() && openRecoveryWarning !== null) {
      openRecoveryWarning({ kind: "update", resume: resumeInstall });
      return null;
    }
    return result;
  }
  openRecoveryWarning({ kind: "update", resume: resumeInstall });
  return null;
}

const resumeInstall = () =>
  beginInstall().then(
    (result) => result.accepted,
    () => false,
  );

// Resumes an exit main has already approved, re-claiming the intent each
// attempt so a draft captured before this attempt's unload still produces a
// warning that names the right action.
function resumeExit(kind: "update" | "quit"): Promise<boolean> {
  pendingUnload = { kind, resume: () => resumeExit(kind) };
  return bridge()
    .resumeQuit()
    .then(
      () => true,
      () => false,
    );
}

// Resumes an intent a round claimed. While that round is still being
// decided, "resume" means answering it again: this window is clear, and
// main proceeds only once every window is. Resuming the quit directly would
// skip a window still holding its warning, and for an update it would quit
// before the install was ever staged. Only after the round proceeded is the
// exit main's to finish, through the approved quit.
function resumeRoundIntent(
  round: { id: number; kind: "update" | "quit" },
  reclaim: () => void,
): Promise<boolean> {
  if (activeRound?.id === round.id) {
    reclaim();
    answerRound(round.id, "clear");
    return Promise.resolve(true);
  }
  if (proceededRound?.id === round.id) return resumeExit(round.kind);
  // The round ended without the exit: nothing to resume.
  return Promise.resolve(false);
}

const closeWindow = () => {
  window.close();
  return Promise.resolve(true);
};

type ExitRisk = {
  key: string;
  label: string;
  reason: string;
  settling: boolean;
  /** This computer keeps the change, so an exit waits for its answer once and never warns of it. */
  safe?: true;
  text?: string;
  copyLabel?: string;
  discard?: () => void;
};

const DOCUMENTS = {
  key: "documents",
  label: "Documents",
  reason: "dohc has not finished saving your open documents.",
  settling: true,
};

const SHARED_MOVES = {
  key: "shared-moves",
  label: "Moved widgets",
  reason: "dohc has not finished saving where you moved widgets on this shared canvas.",
  settling: true,
};

/** What other accounts left here, which goes with dohc. It says how many and nothing else about them. */
function otherAccounts(): ExitRisk[] {
  const work = parkedWork();
  if (work.length === 0) return [];
  return [
    {
      // One more change, or one less, is another question.
      key: `parked:${work.map(({ key }) => key).join()}`,
      label: `${work.length} unfinished ${work.length === 1 ? "change" : "changes"} from another account`,
      reason: `${work.length === 1 ? "It comes" : "They come"} back if that account signs in again before dohc closes.`,
      settling: work.some(({ settling }) => settling),
    },
  ];
}

function changesAtRisk(): ExitRisk[] {
  return [
    ...otherAccounts(),
    ...(hasPendingYDocDeliveries() || hasPendingEditorDrafts() ? [DOCUMENTS] : []),
    ...(hasUnsentSharedMoves() ? [SHARED_MOVES] : []),
    ...collectionFieldWritesAtRisk(),
    ...tableChangesAtRisk(),
    ...pendingSendsAtRisk(),
  ];
}

let approved: ReadonlySet<string> = new Set();
// The changes this computer keeps that an exit already waited for.
const waitedFor = new Set<string>();
let rearmTimer: ReturnType<typeof setTimeout> | undefined;

function rearmGuard(keys: readonly string[] = []): void {
  approved = new Set(keys);
  clearTimeout(rearmTimer);
  if (keys.length > 0 && activeRound === null) rearmTimer = setTimeout(rearmGuard, BYPASS_REARM_MS);
}

const unapproved = (risk: { key: string; safe?: true }) =>
  !approved.has(risk.key) && !(risk.safe && waitedFor.has(risk.key));
/** What an exit now would lose. */
const changesLost = () => changesAtRisk().filter((risk) => !risk.safe);

function hasUnapprovedRisks(covered = approved): boolean {
  return [...atRiskOrphanedDraftIds().map((id) => ({ key: `draft:${id}` })), ...changesLost()].some(
    (risk) => !covered.has(risk.key),
  );
}

function hasUnsettledWrites(): boolean {
  return changesAtRisk().some((risk) => risk.settling && unapproved(risk));
}

async function settleWritesForExit(): Promise<void> {
  let stops: Array<() => void> = [];
  let deadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([
      settleYDocDeliveries(),
      settlePendingEditorDrafts(),
      settleSharedMoves(COLLECTION_WRITE_STALL_MS),
      new Promise<void>((resolve) => {
        const check = () => {
          const risks = [
            ...collectionFieldWritesAtRisk(),
            ...tableChangesAtRisk(),
            ...pendingSendsAtRisk(),
            ...otherAccounts(),
          ];
          if (!risks.some((risk) => risk.settling && unapproved(risk))) resolve();
        };
        stops = [
          subscribeToCollectionFieldWrites(check),
          subscribeToTableChanges(check),
          subscribeToPendingSends(check),
        ];
        check();
      }),
    ]),
    new Promise((resolve) => (deadline = setTimeout(resolve, COLLECTION_WRITE_STALL_MS))),
  ]);
  clearTimeout(deadline);
  stops.forEach((stop) => stop());
  for (const risk of tableChangesAtRisk()) if (risk.safe) waitedFor.add(risk.key);
}

function warnFor(pending: PendingUnload | null): void {
  const round = [activeRound, proceededRound].find(
    (candidate) => candidate?.kind === pending?.kind,
  );
  if (round && round === proceededRound) heldRound = round.id;
  openRecoveryWarning?.({
    kind: pending?.kind ?? "close",
    resume: pending?.resume ?? closeWindow,
    ...(round ? { round: round.id } : {}),
  });
}

// One drain serves every unload attempt it overlaps: a second beforeunload
// while writes are still landing hands its intent to the drain in flight
// instead of racing a second resume against the first.
let pendingWritesDrain: { pending: PendingUnload | null; request: number } | null = null;

function holdUnloadForWrites(pending: PendingUnload | null): void {
  if (pendingWritesDrain) {
    pendingWritesDrain.pending = pending ?? pendingWritesDrain.pending;
    pendingWritesDrain.request = exitRequest;
    return;
  }
  const drain = { pending, request: exitRequest };
  pendingWritesDrain = drain;
  void settleWritesForExit().then(() => {
    if (pendingWritesDrain !== drain) return;
    pendingWritesDrain = null;
    if (drain.request !== exitRequest) return;
    const claimed = drain.pending;
    const roundAsks = claimed !== null && activeRound?.kind === claimed.kind;
    if (changesLost().some(unapproved) || (roundAsks && hasUnapprovedRisks())) {
      rearmGuard();
      return warnFor(claimed);
    }
    if (claimed) pendingUnload = claimed;
    void (claimed?.resume ?? closeWindow)().then((unloading) => {
      // A resume that failed without unloading must not label a later,
      // unrelated close (`requestGuardedReload` precedent).
      if (!unloading && claimed && pendingUnload === claimed) {
        pendingUnload = null;
      }
    });
  });
}

// Test seam: this module's state is deliberately app-run scoped, so suites
// reset it between tests instead of leaking an unclaimed intent into the next
// one.
export function resetGuardedExits(): void {
  exitRequest += 1;
  pendingUnload = null;
  pendingWritesDrain = null;
  activeRound = null;
  proceededRound = null;
  heldRound = null;
  roundRequest = null;
  waitedFor.clear();
  rearmGuard();
}

// The install's own exit runs through beforeunload like any other unload, and
// a draft captured between the recovery check and that exit blocks it there.
// The warning must then name what the user was actually
// doing — a restart, not a close — so the intent is claimed before the call.
//
// The resume is the quit, never a second install: quitAndInstall's latch is
// one-shot and already spent by the time beforeunload can fire, and main has
// pre-approved the quit it started. A plain window.close() would also strand
// the staged installer on macOS, where closing a window does not quit.
async function beginInstall(): Promise<UpdateActionResult> {
  const request = exitRequest;
  for (;;) {
    const result = await attemptInstall();
    if (result.accepted || !hasUnsettledWrites()) return result;
    if (request !== exitRequest) return result;
    // Main can observe an edit accepted after the renderer's first drain.
    // A refused install has not consumed the updater's one-shot latch.
    await settleWritesForExit();
    if (request !== exitRequest || hasUnapprovedRisks()) return result;
  }
}

function attemptInstall(): Promise<UpdateActionResult> {
  const attempt: PendingUnload = {
    kind: "update",
    resume: () => resumeExit("update"),
  };
  pendingUnload = attempt;
  const forget = () => {
    // An install that never started must not label a later, unrelated close
    // "Restart" (`requestGuardedReload` precedent).
    if (pendingUnload === attempt) pendingUnload = null;
  };
  return bridge()
    .installUpdate()
    .then(
      (result) => {
        if (!result.accepted) forget();
        return result;
      },
      (error: unknown) => {
        forget();
        throw error;
      },
    );
}

// Fail-safe for a bypassed unload that never happens and gives no failure
// signal (window.close can be vetoed by another listener): the guard comes
// back on its own. Not a rejection limit — real unloads land in
// milliseconds; this only bounds how long the drafts go unguarded.
const BYPASS_REARM_MS = 10_000;
// Set-aside drafts are persisted on capture and restored on launch,
// so most of them now survive closing, reloading, quitting, and
// restarting into an update. What cannot be persisted still dies with the app
// run — a secret-classified path never enters plaintext storage, and a
// storage refusal leaves the text in memory — and destroying that text is
// irreversible, so it must be announced before it runs (product invariant).
// Electron cancels a close silently on preventDefault, so the dialog below is
// the announcement, and it carries the at-risk drafts with their own
// Copy/Dismiss: the warning must offer the very actions it demands.
//
// This mounts above AppErrorBoundary (see main.tsx): a crash unmounts the
// shell, and the crash screen's "Reload dohc" must not destroy the drafts
// unannounced. The store already lives outside React, so this guard needs
// nothing from the crashed tree.
export function RecoveryCloseGuard(props: { children: ReactNode }) {
  const [closeWarning, setCloseWarning] = useState<{
    // What the user asked for — the confirm button resumes exactly it.
    kind: UnloadKind;
    resume: () => Promise<boolean>;
    // The exit round this dialog answers for, when main is waiting on it,
    // or the proceeded round whose exit this window's veto holds. A newer
    // reload or close holds no round.
    round?: number;
  } | null>(null);
  // Live, not a snapshot: the dialog embeds Copy/Dismiss,
  // so the count must follow every dismissal, and an emptied dialog has
  // nothing left to warn about. Only the drafts an exit would destroy belong
  // here — a restored draft comes back on its own.
  const allDrafts = useAllOrphanedDrafts();
  const liveDrafts = useMemo(() => allDrafts.filter((row) => !row.persisted), [allDrafts]);
  const warningOpen = closeWarning !== null;
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(startListAccount, []);
  // What other accounts left here changes with the account.
  useListAccount();
  useEffect(() => {
    if (!warningOpen) return;
    const stops = [
      onPendingEditorDraftSettled(refresh),
      subscribeToCollectionFieldWrites(refresh),
      subscribeToTableChanges(refresh),
      subscribeToPendingSends(refresh),
    ];
    return () => stops.forEach((stop) => stop());
  }, [warningOpen]);
  const changes = warningOpen ? changesLost() : [];
  const liveCount = liveDrafts.length + changes.length;
  const warningVisible = warningOpen && liveCount > 0;
  const warningRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const showCloseWarning = (warning: {
    kind: UnloadKind;
    resume: () => Promise<boolean>;
    round?: number;
  }) => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && !warningRef.current?.contains(active)) {
      returnFocusRef.current = active;
    }
    pausePendingSends(true);
    setCloseWarning((current) =>
      current?.round !== undefined && warning.round === undefined ? current : warning,
    );
  };
  useEffect(() => {
    if (!warningOpen || liveCount !== 0) return;
    // The last change at risk was resolved or saved: nothing is left in the
    // way of the exit the person asked for, so it resumes. For a round main
    // is still deciding, resuming answers this window's part of it.
    const resume = closeWarning?.resume;
    setCloseWarning(null);
    const request = exitRequest;
    void resume?.().then((unloading) => {
      if (!unloading && request === exitRequest) pausePendingSends(false);
    });
    // closeWarning is read once, at the moment the count reaches zero.
  }, [warningOpen, liveCount]);
  useEffect(() => {
    if (!warningVisible) return;
    return () => {
      const returnTarget = returnFocusRef.current;
      if (returnTarget?.isConnected) returnTarget.focus();
      returnFocusRef.current = null;
    };
  }, [warningVisible]);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      exitRequest += 1;
      // Consumed either way: if this unload proceeds the slot dies with the
      // page, and if it is blocked the dialog now owns the answer.
      const pending = pendingUnload;
      pendingUnload = null;
      if (hasUnsettledWrites()) {
        // An accepted collection cell edit has not reached its record yet.
        // Stop the unload, land the queue, then rerun EXACTLY the requested
        // action — whose own beforeunload re-checks the drafts. The draft
        // approval is NOT consumed here: this is the same attempt, resumed.
        event.preventDefault();
        void bridge().holdQuit();
        holdUnloadForWrites(pending);
        return;
      }
      if (!hasUnapprovedRisks(activeRound === null ? approved : new Set())) {
        // One-shot: an approval is consumed by the unload it
        // permits — never a later, unrelated close. While main is still
        // deciding a round, no unload is that round's exit.
        rearmGuard();
        return;
      }
      // Past this line the store holds a draft the user never saw. The earlier
      // approval does not cover it, so the exit stops and asks again with the
      // full list.
      rearmGuard();
      event.preventDefault();
      // Tell main the exit it approved is not happening.
      // An update install pre-approves the quit before this veto is possible,
      // and an approval that outlives its quit makes the next Cmd+Q skip the
      // ask entirely — arriving here with no pending intent and warning about
      // a "close". Confirming that would call window.close(), which does not
      // quit on macOS.
      void bridge().holdQuit();
      warnFor(pending);
    };
    // Required contract, called directly. The bridge and the preload carry
    // this listener together, so an optional call would define a second
    // supported preload — one where the renderer silently drops exit
    // handling instead of showing the mismatched build.
    //
    // Main asks every workspace window before a quit or an update install.
    // The answer is read at answer time: an edit set aside after this
    // renderer's own check still blocks. It is the live store measured
    // against what the user approved, never a blanket "the user already
    // confirmed": a draft captured after the confirm was in no warning, and
    // quitAndInstall is the last chance to stop.
    //
    // Answer promptly — clear when nothing is at stake, hold when the dialog
    // takes over — so main's hung-renderer fail-safe never fires for a live
    // renderer. A window that is not the one that asked for the restart
    // still gets its own dialog, whose confirm clears its part of the round
    // and whose Go back cancels the whole round.
    const unsubscribeExitRound = bridge().onExitRound((message) => {
      if (message.kind === "proceed") {
        // The exit is on its way: the claimed intent stays for its unload,
        // and a retraction for this round can still take it back.
        if (activeRound?.id === message.roundId) {
          proceededRound = activeRound;
          activeRound = null;
          if (approved.size > 0) rearmGuard([...approved]);
        }
        return;
      }
      if (message.kind !== "request") {
        // The round ended without the exit: cancelled by a window, refused
        // or failed at the updater. A dialog still open for it has nothing
        // left to decide, the approval it granted is off, and the intent
        // claimed for it must not label a later, unrelated close. A restart
        // another window went back on is off here too.
        const exit = forgetRoundIntent(message.roundId);
        if (exit === null) return;
        if (exit === "update") for (const listener of restartStoppedListeners) listener();
        rearmGuard();
        pausePendingSends(false);
        setCloseWarning((current) => (current?.round === message.roundId ? null : current));
        return;
      }
      exitRequest += 1;
      roundRequest = { request: exitRequest, kind: message.exit };
      const round = { id: message.roundId, kind: message.exit };
      activeRound = round;
      clearTimeout(rearmTimer);
      // A quit replaces the restart this window was waiting to see through,
      // so no button keeps showing it under way. A newer restart carries
      // on, and ends through its own round.
      if (proceededRound?.kind === "update" && round.kind === "quit")
        for (const listener of restartStoppedListeners) listener();
      proceededRound = null;
      heldRound = null;
      // Claim the intent up front: a queued reopen can still capture a
      // draft between a clear answer and the exit's own beforeunload, and
      // the warning that blocks it there must resume the QUIT or RESTART.
      // Falling back to window.close() would leave the process running on
      // macOS, and with agent dispatch still alive. The intent keeps its
      // round: resuming it re-answers the round until main proceeds.
      const intent: PendingUnload = {
        kind: round.kind,
        resume: () =>
          resumeRoundIntent(round, () => {
            pendingUnload = intent;
          }),
      };
      pendingUnload = intent;
      if (hasUnsettledWrites()) {
        answerRound(round.id, "hold");
        void bridge().holdQuit();
        holdUnloadForWrites(intent);
        return;
      }
      if (!hasUnapprovedRisks()) {
        answerRound(round.id, "clear");
        return;
      }
      answerRound(round.id, "hold");
      void bridge().holdQuit();
      warnFor(intent);
    });
    // Registered last, so a preload that fails the contract above leaves no
    // listener and no opener behind — a half-installed guard is worse than
    // none, because the cleanup React skips would never remove it.
    window.addEventListener("beforeunload", onBeforeUnload);
    openRecoveryWarning = showCloseWarning;
    return () => {
      openRecoveryWarning = null;
      window.removeEventListener("beforeunload", onBeforeUnload);
      unsubscribeExitRound();
      rearmGuard();
    };
    // rearmGuard and hasUnapprovedRisks read the module store, never
    // render state, so the first closure stays correct; the handlers register
    // once.
  }, []);
  return (
    <>
      {props.children}
      {closeWarning !== null && liveCount > 0 ? (
        <Overlay
          appearance="warning"
          panelRef={warningRef}
          panelProps={{
            "data-testid": "recovery-close-warning",
            ...confirmPanel("recovery-close-warning-title", "recovery-close-warning-body"),
          }}
        >
          <ConfirmationCard icon={UNLOAD_COPY[closeWarning.kind].icon} intent="danger">
            <ConfirmationHead
              titleId="recovery-close-warning-title"
              bodyId="recovery-close-warning-body"
              title={
                changes.length === 0
                  ? `${UNLOAD_COPY[closeWarning.kind].title} without your set-aside ${liveCount === 1 ? "edit" : "edits"}?`
                  : `${UNLOAD_COPY[closeWarning.kind].title} without ${liveCount === 1 ? "your unsaved change" : `${liveCount} unsaved changes`}?`
              }
            >
              {changes.length === 0 ? (
                <p>
                  {`${liveCount} set-aside ${
                    liveCount === 1 ? "edit" : "edits"
                  } will be lost when dohc ${UNLOAD_COPY[closeWarning.kind].verb}.`}{" "}
                  Copy {liveCount === 1 ? "it" : "them"} here to keep the text.
                </p>
              ) : (
                <p>
                  {`${liveCount === 1 ? "It" : "They"} may be lost when dohc ${UNLOAD_COPY[closeWarning.kind].verb}.`}
                  {liveDrafts.length > 0 || changes.some((risk) => risk.text !== undefined)
                    ? " Copy what you need here first."
                    : null}
                </p>
              )}
            </ConfirmationHead>
            <div className="max-h-60 overflow-y-auto">
              <RecoveryList rows={liveDrafts} showWorkspace />
              <ul className="m-0 list-none p-0">
                {changes.map((risk) => (
                  <li
                    key={`${risk.key}:${risk.label}`}
                    data-testid="recovery-change-row"
                    className="flex items-center justify-between gap-2 border-b border-line py-1.5 text-[12px] last:border-b-0"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ink">{risk.label}</span>
                      <span className="block text-muted">{risk.reason}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {risk.text === undefined ? null : (
                        <CopyButton
                          testId="recovery-change-copy"
                          label={risk.copyLabel ?? "Copy value"}
                          getText={() => risk.text ?? null}
                        />
                      )}
                      {risk.discard === undefined ? null : (
                        <SecondaryButton
                          size="row"
                          data-testid="recovery-change-discard"
                          onClick={risk.discard}
                        >
                          Discard
                        </SecondaryButton>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <ConfirmActions>
              <SecondaryButton
                data-testid="recovery-close-goback"
                autoFocus
                onClick={() => {
                  // Going back on a round cancels it for every window: the
                  // originating install settles, and no other window's
                  // dialog keeps asking about an exit that is off. The
                  // approval an earlier local warning granted is off too:
                  // the person is staying, so the next close asks over the
                  // full list. After the round proceeded, a veto here holds
                  // the exit, so going back takes it back from every window
                  // of that round.
                  const round = closeWarning.round ?? heldRound ?? undefined;
                  const exit = round === undefined ? null : forgetRoundIntent(round);
                  if (closeWarning.kind === "update" || exit === "update")
                    for (const listener of restartStoppedListeners) listener();
                  pausePendingSends(false);
                  setCloseWarning(null);
                  if (round !== undefined && exit !== null) {
                    rearmGuard();
                    answerRound(round, "cancel");
                  }
                }}
              >
                Go back
              </SecondaryButton>
              <DangerButton
                data-testid="recovery-close-anyway"
                onClick={() => {
                  // Resume exactly what the user asked for: a requested
                  // reload, restart, or quit must not become a plain exit.
                  const kind = closeWarning.kind;
                  const round = closeWarning.round;
                  const resume = closeWarning.resume;
                  setCloseWarning(null);
                  // The approval is scoped to this attempt:
                  // consumed by the unload it permits, cleared on an explicit
                  // failure signal, and cleared by the fail-safe timer when no
                  // signal exists — a resumed action that never unloads must
                  // not leave a later close unguarded.
                  //
                  // It is scoped to THIS LIST too: the user
                  // approved losing the changes the dialog just showed, and a
                  // reopen queued behind this click can still set one more
                  // aside. That draft keeps its notice and its Copy edits button,
                  // and the gates below refuse to exit over it.
                  rearmGuard([
                    ...liveDrafts.map((row) => `draft:${row.draft.id}`),
                    ...changes.map((risk) => risk.key),
                  ]);
                  // A dialog answering a pending round clears this window's
                  // part of it. Main proceeds only when every window is
                  // clear; the exit itself then comes back through the
                  // approved quit, or the original install, so nothing is
                  // resumed here.
                  if (round !== undefined && activeRound?.id === round) {
                    pendingUnload = { kind: activeRound.kind, resume };
                    answerRound(round, "clear");
                    return;
                  }
                  const request = exitRequest;
                  void resume().then((unloading) => {
                    if (unloading || request !== exitRequest) return;
                    // The action did not unload. When a draft this approval
                    // never covered is why — the boundary re-check refuses an
                    // install for it — the user gets the decision back, now
                    // over the full list. Any other
                    // failure (an updater that is not ready) re-arms in
                    // silence, exactly as before: nothing new is at stake.
                    const uncovered = hasUnapprovedRisks();
                    rearmGuard();
                    pausePendingSends(false);
                    if (uncovered) showCloseWarning({ kind, resume });
                  });
                }}
              >
                {UNLOAD_COPY[closeWarning.kind].confirm}
              </DangerButton>
            </ConfirmActions>
          </ConfirmationCard>
        </Overlay>
      ) : null}
    </>
  );
}
