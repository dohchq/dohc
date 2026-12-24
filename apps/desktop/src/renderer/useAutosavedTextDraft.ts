import {
  KEPT_IN_HISTORY,
  SAVED_HERE,
  SAVING,
  saveProblem,
  saveStateEqual,
  type SaveState,
} from "@dohc/workspace-contracts/save-state";
import { notifyPendingEditorDraftSettled, registerPendingEditorDraft } from "./pendingEditorDrafts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { bridge } from "./bridge";
import { useSeenWidget } from "./canvas/seen";
import { captureOrphanedDraft, useOrphanedDrafts } from "./orphanedDrafts";
import { reportTextSave } from "./shell/useDocumentSaveNotices";
import { openVersionOf } from "./documentVersionKey";
import { VERSION_CHANGED, type SharedLocalDocument } from "./sharedLocalDocument";

export const AUTOSAVE_DEBOUNCE_MS = 800;

function publishOwnedUnmountDraft(buffer: SharedLocalDocument, body: string, source: object): void {
  const current = buffer.getSnapshot();
  if (current.source !== null && current.source !== source) return;
  buffer.publishDraft(body, source);
}

export type DraftFlushOptions = { captureOnFailure?: boolean };

export type DraftFlush = (options?: DraftFlushOptions) => Promise<void>;

// The autosave for every file that is not engine-backed: CSV, JSON, text,
// drawings, and the Markdown a Page edits without a live document. It owns
// three write seams (an armed timer, an unmount flush, and the shell's flush)
// and the opening gate. A version switch bumps `reopenKey`, the reread it
// triggers leaves the pre-switch body on screen, and without the gate the
// armed timer would land that body on the post-switch tree.
//
// Every gate here reads a REF at call time, never a prop. Routing the signal
// through `disabled` (or any dep) is actively worse: the unmount-flush effect
// would re-run on the flip, and its previous cleanup — whose closure still
// says writes are allowed — would issue the very write the flip was meant to
// stop.
export function useAutosavedTextDraft(props: {
  body: string;
  contentHash: string | null;
  contentRequestId: number;
  contentReadTicket: number;
  latestContentRequestId: number;
  workspaceId: string;
  path: string;
  disabled?: boolean;
  // Bumped when the active version changes or the document reopens. The
  // transition sets a pending draft aside.
  reopenKey?: number;
  // Reactive wake signal for the reread landing. The shared ref below remains
  // armed until this hook applies the landed body.
  switchReadPending: boolean;
  switchUnresyncedRef: { current: boolean };
  refreshAfterConflict: () => void;
  localBuffer: SharedLocalDocument;
  // A refusal the parent assigns during its own render. It reaches a write
  // even in the commit that unmounts this view.
  writesRefusedRef?: { readonly current: boolean };
  // For a surface whose editor keeps what a read would lose (the Page's rich
  // editor keeps its caret and undo). Landed reads wait while it is editing,
  // and every version switch resyncs it, not only one with a pending draft.
  // While `live`, a live document owns the text, and a switch leaves it alone.
  holdReads?: { editing: boolean; live: boolean };
  // A live document owns the text and reports its own edits.
  live?: boolean;
  // The text shown was replaced: a read was accepted or the surface resynced
  // ("read"), another pane's draft was adopted ("peer"), or this pane's draft
  // reached disk ("written").
  onReplaced?: (text: string, cause: "read" | "peer" | "written") => void;
}) {
  const [draft, setDraft] = useState(props.body);
  const [saveState, setSaveStateValue] = useState<SaveState>(SAVED_HERE);
  const setSaveState = (state: SaveState) => {
    setSaveStateValue((current) => (saveStateEqual(current, state) ? current : state));
  };
  const [writerSettledEpoch, setWriterSettledEpoch] = useState(0);
  // The version whose text this surface shows. It moves only once the reread
  // after a version change lands, so text typed before that keeps its own.
  const madeIn = useRef(openVersionOf(props.workspaceId));
  madeIn.current ??= openVersionOf(props.workspaceId);
  const setTextAside = (text: string) =>
    captureOrphanedDraft(props.workspaceId, props.path, text, undefined, madeIn.current);
  const localSource = useRef<object>({});
  const activeLocalBuffer = useRef(props.localBuffer);
  activeLocalBuffer.current = props.localBuffer;
  const sharedSnapshot = useSyncExternalStore(
    props.localBuffer.subscribe,
    props.localBuffer.getSnapshot,
    props.localBuffer.getSnapshot,
  );
  const pendingDraftOwner = useSyncExternalStore(
    props.localBuffer.subscribe,
    props.localBuffer.getPendingDraftSource,
    props.localBuffer.getPendingDraftSource,
  );
  const seen = useSeenWidget();
  const live = props.live ?? props.holdReads?.live ?? false;
  useEffect(() => (live ? undefined : seen?.editing()), [seen, live]);
  // `text`: what an edit made elsewhere left here.
  const edited = useRef((_here: boolean, _text?: string) => {});
  edited.current = (here, text) => {
    if (live) return;
    const file = [props, ...(sharedSnapshot.dirty ? [] : [sharedSnapshot])];
    seen?.edited(here, file.find((each) => each.body === text)?.contentHash);
  };
  const onReplaced = useRef(props.onReplaced);
  onReplaced.current = props.onReplaced;
  const sharedRevision = useRef<{
    buffer: SharedLocalDocument;
    revision: number;
  } | null>(null);
  const orphanedDrafts = useOrphanedDrafts(props.workspaceId, props.path);
  const latestDraft = useRef(props.body);
  const baseContentRequestId = useRef(props.contentRequestId);
  const latestSnapshot = useRef({
    body: props.body,
    contentHash: props.contentHash,
    requestId: props.contentRequestId,
    readTicket: props.contentReadTicket,
  });
  latestSnapshot.current = {
    body: props.body,
    contentHash: props.contentHash,
    requestId: props.contentRequestId,
    readTicket: props.contentReadTicket,
  };
  const latestContentRequestId = useRef(props.latestContentRequestId);
  latestContentRequestId.current = props.latestContentRequestId;
  const acceptedRequestFloor = useRef(0);
  const staleBaseline = useRef(false);
  const flushConflict = useRef(false);
  const conflictContentHash = useRef<string | null>(null);
  // History saved the text the conflicting write sent.
  const keptInHistory = useRef(false);
  const conflictRequestId = useRef(0);
  const conflictRefreshRequestId = useRef<number | null>(null);
  const verifyAfterRequestId = useRef<number | null>(null);
  const editGeneration = useRef(0);
  const blockedEditGeneration = useRef(-1);
  const capturedConflictDraft = useRef<string | null>(null);
  const conflictDraftId = useRef<number | null>(null);
  const unmounted = useRef(false);
  // Only accepted external values advance this revision. Local draft echoes
  // must not make CodeMirror replay an older controlled value.
  const valueRevision = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unsavedDraft = useRef(false);
  // One tail owns every writer that has entered, including writers waiting
  // behind an in-flight save. The shell flush can therefore join the whole
  // obligation instead of observing only the write that currently holds it.
  const writeChain = useRef<Promise<void>>(Promise.resolve());
  const writersLive = useRef(0);
  const flushBarrier = useRef(false);
  const flushInFlight = useRef<Promise<void> | null>(null);
  const exitFlush = useRef<DraftFlush>(() => Promise.resolve());
  const exitCapturedDraft = useRef<{ generation: number; text: string } | null>(null);
  const captureStalledExit = useRef(() => {});
  captureStalledExit.current = () => {
    // A previous recovery may have been dismissed. Capture a fresh copy for
    // this stalled exit before releasing its hold.
    props.localBuffer.materializePendingDraft();
    capturedConflictDraft.current = null;
    captureFailedFlush();
    exitCapturedDraft.current = { generation: editGeneration.current, text: latestDraft.current };
  };

  // Assigned during render, read at call time — `readOnlyRef` precedent.
  const disabledRef = useRef(props.disabled);
  disabledRef.current = props.disabled;
  const switchReadPendingRef = useRef(props.switchReadPending);
  switchReadPendingRef.current = props.switchReadPending;
  const writesRefused = useRef(props.writesRefusedRef);
  writesRefused.current = props.writesRefusedRef;
  const writesBlocked = () =>
    disabledRef.current === true ||
    props.switchUnresyncedRef.current === true ||
    writesRefused.current?.current === true ||
    staleBaseline.current;
  // What a write did to the file it wrote, for the shell's save notices.
  // Their Try again saves the newest draft only while this editor still
  // shows that file and can write it.
  const saveNowRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const reportSave = (failure: { cause?: unknown } | null, writtenText?: string) => {
    const written = props.localBuffer;
    reportTextSave(
      props.workspaceId,
      props.path,
      failure && {
        ...failure,
        retry: () => {
          if (unmounted.current || activeLocalBuffer.current !== written || writesBlocked())
            return false;
          void saveNowRef.current();
          return true;
        },
      },
      writtenText,
    );
  };

  useEffect(() => {
    if (
      !sharedSnapshot.initialized ||
      (sharedRevision.current?.buffer === props.localBuffer &&
        sharedRevision.current.revision === sharedSnapshot.revision)
    ) {
      return;
    }
    sharedRevision.current = {
      buffer: props.localBuffer,
      revision: sharedSnapshot.revision,
    };
    const bodyChanged = latestDraft.current !== sharedSnapshot.body;
    latestDraft.current = sharedSnapshot.body;
    setSaveState(sharedSnapshot.saveState);
    if (sharedSnapshot.saveState.kind === "saved-here" && !sharedSnapshot.dirty && !bodyChanged) {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      unsavedDraft.current = false;
    }
    if (sharedSnapshot.source === localSource.current || !bodyChanged) {
      return;
    }
    valueRevision.current += 1;
    edited.current(false, sharedSnapshot.body);
    setDraft(sharedSnapshot.body);
    onReplaced.current?.(sharedSnapshot.body, "peer");
  }, [sharedSnapshot]);

  // Another pane's lazy draft is unsaved work the shared body cannot show yet.
  useEffect(() => {
    if (pendingDraftOwner !== null && disabledRef.current !== true) setSaveState(SAVING);
  }, [pendingDraftOwner, props.disabled]);

  // The newest text typed here, a lazy draft's included.
  function latestConflictDraft() {
    return unmounted.current
      ? latestDraft.current
      : (props.localBuffer.takePendingDraft(localSource.current) ?? latestDraft.current);
  }

  function captureLatestConflictDraft(captured = latestConflictDraft()) {
    if (capturedConflictDraft.current === captured) return;
    conflictDraftId.current = setTextAside(captured);
    capturedConflictDraft.current = captured;
  }

  function captureFailedFlush() {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    unsavedDraft.current = false;
    blockedEditGeneration.current = Math.max(blockedEditGeneration.current, editGeneration.current);
    captureLatestConflictDraft();
    if (!unmounted.current)
      setSaveState(saveProblem("error", "dohc could not confirm the file was saved."));
  }

  // A conflict already set the draft aside and put the file's text here, so
  // a failed flush sets aside only what someone typed since.
  function captureFailedFlushUnlessSetAside() {
    if (flushConflict.current && !unsavedDraft.current) return;
    captureFailedFlush();
  }

  function acceptSnapshot(
    snapshot: {
      body: string;
      contentHash: string | null;
      requestId: number;
      readTicket: number;
    },
    state: SaveState,
  ): boolean {
    if (
      !props.localBuffer.acceptRead(
        snapshot.body,
        snapshot.contentHash,
        localSource.current,
        state.kind === "error" || state.kind === "kept-in-history",
        snapshot.readTicket,
      )
    ) {
      const current = props.localBuffer.getSnapshot();
      if (
        activeLocalBuffer.current === props.localBuffer &&
        props.switchUnresyncedRef.current &&
        !switchReadPendingRef.current &&
        current.initialized &&
        current.contentHash === snapshot.contentHash
      ) {
        props.switchUnresyncedRef.current = false;
      }
      return false;
    }
    sharedRevision.current = {
      buffer: props.localBuffer,
      revision: props.localBuffer.getSnapshot().revision,
    };
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (staleBaseline.current && unsavedDraft.current) {
      captureLatestConflictDraft();
    }
    unsavedDraft.current = false;
    blockedEditGeneration.current = Math.max(blockedEditGeneration.current, editGeneration.current);
    staleBaseline.current = false;
    baseContentRequestId.current = snapshot.requestId;
    if (
      verifyAfterRequestId.current !== null &&
      snapshot.requestId > verifyAfterRequestId.current
    ) {
      verifyAfterRequestId.current = null;
    }
    acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, snapshot.requestId);
    if (latestDraft.current !== snapshot.body) {
      valueRevision.current += 1;
      edited.current(false, snapshot.body);
    }
    setDraft(snapshot.body);
    latestDraft.current = snapshot.body;
    setSaveState(state);
    props.switchUnresyncedRef.current = false;
    onReplaced.current?.(snapshot.body, "read");
    return true;
  }

  function acceptConflictSnapshotIfCurrent(): boolean {
    const snapshot = latestSnapshot.current;
    const shared = props.localBuffer.getSnapshot();
    if (
      (snapshot.contentHash !== conflictContentHash.current &&
        snapshot.requestId <= conflictRequestId.current) ||
      (shared.initialized && !shared.dirty && shared.contentHash !== snapshot.contentHash)
    ) {
      return false;
    }
    return acceptSnapshot(
      snapshot,
      keptInHistory.current
        ? KEPT_IN_HISTORY
        : saveProblem("error", "dohc could not confirm the file was saved."),
    );
  }

  function reconcileConflictSnapshot() {
    if (acceptConflictSnapshotIfCurrent()) return;
    const shared = props.localBuffer.getSnapshot();
    if (shared.dirty && (shared.source !== localSource.current || writersLive.current > 0)) {
      return;
    }
    const requestId = latestSnapshot.current.requestId;
    if (conflictRefreshRequestId.current === requestId) return;
    conflictRefreshRequestId.current = requestId;
    props.refreshAfterConflict();
  }

  useEffect(() => {
    const id = conflictDraftId.current;
    if (!flushConflict.current || staleBaseline.current || id === null) return;
    if (orphanedDrafts.some((draft) => draft.id === id)) return;
    conflictDraftId.current = null;
    capturedConflictDraft.current = null;
    flushConflict.current = false;
    setSaveState(SAVED_HERE);
  }, [orphanedDrafts, saveState, props.contentRequestId]);

  // Takes the read this surface renders as its baseline, unless a draft or a
  // write owns the document.
  function acceptLandedRead() {
    if (
      verifyAfterRequestId.current !== null &&
      latestSnapshot.current.requestId <= verifyAfterRequestId.current
    ) {
      return;
    }
    if (unsavedDraft.current) return;
    if (writersLive.current > 0) return;
    if (latestSnapshot.current.requestId <= acceptedRequestFloor.current) return;
    acceptSnapshot(latestSnapshot.current, SAVED_HERE);
  }

  useEffect(() => {
    if (props.switchReadPending) return;
    if (staleBaseline.current) {
      reconcileConflictSnapshot();
      return;
    }
    // On a held surface, a write that raced a newer read is checked against
    // that read, even after the surface turned read-only. A different file is
    // a conflict.
    const snapshot = latestSnapshot.current;
    const floor = verifyAfterRequestId.current;
    if (
      props.holdReads &&
      !props.holdReads.live &&
      floor !== null &&
      snapshot.requestId > floor &&
      !unsavedDraft.current &&
      writersLive.current === 0
    ) {
      if (snapshot.contentHash === props.localBuffer.getSnapshot().contentHash) {
        verifyAfterRequestId.current = null;
        baseContentRequestId.current = snapshot.requestId;
        acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, snapshot.requestId);
        setSaveState(SAVED_HERE);
        return;
      }
      flushConflict.current = true;
      conflictContentHash.current = snapshot.contentHash;
      conflictRequestId.current = snapshot.requestId;
      captureLatestConflictDraft();
      acceptSnapshot(snapshot, saveProblem("error", "dohc could not confirm the file was saved."));
      return;
    }
    if (props.holdReads?.editing) return;
    acceptLandedRead();
    // acceptSnapshot reads mutable write state and the exact body/hash pair
    // above. The dependencies name the authoritative snapshot identity.
  }, [
    props.body,
    props.contentHash,
    props.contentRequestId,
    props.path,
    sharedSnapshot,
    props.switchReadPending,
    props.switchUnresyncedRef,
    props.holdReads?.editing,
    writerSettledEpoch,
  ]);

  // A switch can swap the buffer in the render that sets the draft aside, so a
  // lazy draft is taken from the buffer it was typed on.
  const lazyDraftBuffer = useRef(props.localBuffer);
  function setAsideDraft() {
    unsavedDraft.current = false;
    const text =
      lazyDraftBuffer.current.takePendingDraft(localSource.current) ?? latestDraft.current;
    setTextAside(text);
  }

  function showResynced(body: string) {
    valueRevision.current += 1;
    setDraft(body);
    if (latestDraft.current !== body) edited.current(false, body);
    latestDraft.current = body;
    baseContentRequestId.current = props.contentRequestId;
    acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, props.contentRequestId);
    onReplaced.current?.(body, "read");
  }

  // Cancel-and-restore, during the render that first sees the new version.
  // The armed write would land the previous version's text on the tree the
  // switch just bound; dropping it silently would lose keystrokes. So it is
  // set aside into the same store the markdown notice reads, and the surface
  // goes back to the document.
  const reopenKeyRef = useRef(props.reopenKey);
  const wasRefused = useRef(props.switchReadPending);
  // Two moments, one transition: the switch itself, and the reread landing
  // with something typed while writes were refused. Both leave a draft built
  // on the version the user has left.
  const refusalLifted =
    !props.holdReads && wasRefused.current === true && props.switchReadPending !== true;
  wasRefused.current = props.switchReadPending;
  if (props.reopenKey !== reopenKeyRef.current || refusalLifted) {
    reopenKeyRef.current = props.reopenKey;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (unsavedDraft.current) {
      setAsideDraft();
      let resyncBody = props.body;
      let resyncSaveState: SaveState = SAVED_HERE;
      if (refusalLifted) {
        // A duplicate pane whose read landed first can already have published
        // an edit built on this version. That draft owns the shared buffer,
        // and resetting to the disk snapshot would discard it — the same
        // ownership rule the markdown resync applies.
        const sharedBeforeResync = props.localBuffer.getSnapshot();
        const peerDraftPending =
          sharedBeforeResync.dirty && sharedBeforeResync.source !== localSource.current;
        if (peerDraftPending) {
          resyncBody = sharedBeforeResync.body;
          resyncSaveState = sharedBeforeResync.saveState;
        } else {
          props.localBuffer.reset(props.body, props.contentHash, localSource.current);
        }
      }
      setSaveState(resyncSaveState);
      showResynced(resyncBody);
    }
  }
  if (!props.holdReads && !props.switchReadPending)
    madeIn.current = openVersionOf(props.workspaceId);

  // A held surface resyncs when the switch reread lands, in an effect: the
  // reset notifies every pane that shares the document.
  const liftArmed = useRef(false);
  if (props.switchReadPending) liftArmed.current = true;
  useEffect(() => {
    if (!props.holdReads || props.switchReadPending || !liftArmed.current) return;
    liftArmed.current = false;
    if (props.holdReads.live) {
      madeIn.current = openVersionOf(props.workspaceId);
      return;
    }
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (unsavedDraft.current) {
      setAsideDraft();
      setSaveState(SAVED_HERE);
    }
    madeIn.current = openVersionOf(props.workspaceId);
    // A pane whose read landed first may already have published an edit on
    // this version. That draft owns the document.
    const shared = props.localBuffer.getSnapshot();
    const peerDraftPending = shared.dirty && shared.source !== localSource.current;
    if (peerDraftPending) setSaveState(shared.saveState);
    else props.localBuffer.reset(props.body, props.contentHash, localSource.current);
    showResynced(peerDraftPending ? shared.body : props.body);
  }, [props.switchReadPending]);

  async function writeDraftNow(
    options: {
      rejectOnError?: boolean;
      fromFlush?: boolean;
      textSnapshot?: string;
      captureOnFailure?: boolean;
      releaseUnusedDraft?: boolean;
    } = {},
  ): Promise<void> {
    if (flushBarrier.current && !options.fromFlush) {
      if (options.captureOnFailure && options.textSnapshot !== undefined) {
        captureLatestConflictDraft(options.textSnapshot);
        if (options.releaseUnusedDraft) props.localBuffer.releaseUnusedDraft();
      }
      return;
    }
    const enteredEditGeneration = editGeneration.current;
    const run = async (): Promise<void> => {
      props.localBuffer.materializePendingDraft();
      if (
        enteredEditGeneration <= blockedEditGeneration.current &&
        !props.localBuffer.getSnapshot().dirty
      ) {
        return;
      }
      const current = props.localBuffer.getSnapshot();
      if (
        activeLocalBuffer.current === props.localBuffer &&
        props.switchUnresyncedRef.current &&
        !switchReadPendingRef.current &&
        current.initialized &&
        current.contentHash === latestSnapshot.current.contentHash
      ) {
        props.switchUnresyncedRef.current = false;
      }
      if (writesBlocked()) {
        if (props.localBuffer.getSnapshot().dirty) {
          props.localBuffer.markError();
        }
        if (options.captureOnFailure && options.textSnapshot !== undefined) {
          captureLatestConflictDraft(options.textSnapshot);
          if (options.releaseUnusedDraft) props.localBuffer.releaseUnusedDraft();
        }
        return;
      }
      if (options.textSnapshot !== undefined) {
        publishOwnedUnmountDraft(props.localBuffer, options.textSnapshot, localSource.current);
      }
      const issuedBaseRequestId = baseContentRequestId.current;
      const issuedEditGeneration = editGeneration.current;
      unsavedDraft.current = false;
      if (!unmounted.current) setSaveState(SAVING);
      let issuedText: string | null = null;
      let answered = false;
      try {
        const writing = props.localBuffer.write(
          localSource.current,
          (text, expectedContentHash) => {
            issuedText = text;
            return bridge().writeWorkspaceText({
              workspaceId: props.workspaceId,
              relativePath: props.path,
              text,
              expectedContentHash,
              ...(madeIn.current !== undefined ? { expectedVersionId: madeIn.current } : {}),
            });
          },
        );
        if (options.releaseUnusedDraft) props.localBuffer.releaseUnusedDraft();
        const result = await writing;
        answered = true;
        reportSave(
          result.status === "no-baseline" ? {} : null,
          result.status === "written" ? result.body : undefined,
        );
        if (activeLocalBuffer.current !== props.localBuffer) {
          if (result.status !== "written" && result.status !== "skipped") {
            setTextAside(result.body);
          }
          return;
        }
        const text = result.body;
        latestDraft.current = props.localBuffer.getSnapshot().body;
        if (result.status === "skipped") {
          if (!unmounted.current) setSaveState(SAVED_HERE);
          return;
        }
        if (result.status === "no-baseline") {
          unsavedDraft.current = true;
          if (options.captureOnFailure && options.textSnapshot !== undefined) {
            captureLatestConflictDraft(options.textSnapshot);
          }
          if (!unmounted.current)
            setSaveState(saveProblem("error", "dohc could not confirm the file was saved."));
          if (options.rejectOnError) {
            throw new Error("dohc cannot save this draft without the current file version.");
          }
          return;
        }
        if (result.status === "version-changed") {
          // The text belongs to the version it was made in, which offers it when it opens again.
          if (saveTimer.current) {
            clearTimeout(saveTimer.current);
            saveTimer.current = null;
          }
          unsavedDraft.current = false;
          blockedEditGeneration.current = Math.max(
            blockedEditGeneration.current,
            editGeneration.current,
          );
          captureLatestConflictDraft();
          if (!unmounted.current) setSaveState(saveProblem("error", VERSION_CHANGED));
          if (options.rejectOnError) throw new Error(VERSION_CHANGED);
          return;
        }
        if (result.status === "conflict") {
          if (saveTimer.current) {
            clearTimeout(saveTimer.current);
            saveTimer.current = null;
          }
          staleBaseline.current = true;
          keptInHistory.current = result.keptInHistory === true;
          conflictContentHash.current = result.currentContentHash;
          conflictRequestId.current = latestSnapshot.current.requestId;
          blockedEditGeneration.current = Math.max(
            blockedEditGeneration.current,
            editGeneration.current,
          );
          unsavedDraft.current = false;
          // History has the text this write sent. Only typing after it is set aside.
          const newest = latestConflictDraft();
          const setAside = !keptInHistory.current || newest !== text;
          if (setAside) {
            flushConflict.current = true;
            captureLatestConflictDraft(newest);
          }
          if (!unmounted.current) {
            setSaveState(
              keptInHistory.current
                ? KEPT_IN_HISTORY
                : saveProblem("error", "The file changed on disk."),
            );
            reconcileConflictSnapshot();
          }
          if (options.rejectOnError && setAside) {
            throw new Error("The file changed on disk while dohc saved it.");
          }
          return;
        }
        acceptedRequestFloor.current = Math.max(acceptedRequestFloor.current, issuedBaseRequestId);
        if (latestContentRequestId.current > issuedBaseRequestId) {
          verifyAfterRequestId.current = latestContentRequestId.current;
          if (!unmounted.current) {
            setSaveState(SAVING);
            props.refreshAfterConflict();
          }
          return;
        }
        // A user can keep typing while this write is in flight, and a lazy
        // draft does not change the text until it is serialized. Never repaint
        // that newer draft with the older text that just reached disk.
        if (unmounted.current) return;
        if (editGeneration.current === issuedEditGeneration && latestDraft.current === text) {
          setDraft(text);
          setSaveState(SAVED_HERE);
          onReplaced.current?.(text, "written");
        } else if (!unsavedDraft.current) {
          setSaveState(SAVED_HERE);
        }
      } catch (error) {
        // A write that rejected is a failed save. A throw after the write
        // answered comes from handling that answer, which is reported above.
        if (!answered) reportSave({ cause: error });
        if (activeLocalBuffer.current !== props.localBuffer) {
          if (issuedText !== null) {
            setTextAside(issuedText);
          }
          if (options.rejectOnError) throw error;
          return;
        }
        unsavedDraft.current = true;
        if (options.captureOnFailure && options.textSnapshot !== undefined) {
          captureLatestConflictDraft(options.textSnapshot);
        }
        if (!unmounted.current)
          setSaveState(saveProblem("error", "dohc could not confirm the file was saved."));
        if (options.rejectOnError) throw error;
      }
    };
    const runsNow = writersLive.current === 0;
    writersLive.current += 1;
    const queued = (runsNow ? run() : writeChain.current.then(run)).finally(() => {
      writersLive.current -= 1;
      if (writersLive.current === 0 && !unsavedDraft.current) notifyPendingEditorDraftSettled();
      if (!unmounted.current) setWriterSettledEpoch((epoch) => epoch + 1);
    });
    writeChain.current = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async function saveNow(): Promise<void> {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    await writeDraftNow();
  }
  saveNowRef.current = saveNow;

  // A string is the whole draft. A function is a lazy draft: the surface's
  // editor serializes it only when something needs the text.
  function scheduleSave(next: string | (() => string)) {
    if (typeof next === "function") {
      lazyDraftBuffer.current = props.localBuffer;
      props.localBuffer.setPendingDraft({
        source: localSource.current,
        materialize: () => {
          latestDraft.current = next();
          return latestDraft.current;
        },
      });
      editGeneration.current += 1;
      armSave();
      return;
    }
    // A busy renderer can deliver an edit before the effect above accepts the
    // read this surface already shows. Once the edit marks the draft unsaved,
    // that effect never accepts it, and the draft has no baseline to save
    // against. An edit of exactly that read's text accepts it first. A held
    // surface accepts its read while opening and never mid-edit.
    if (
      !props.holdReads &&
      !switchReadPendingRef.current &&
      !staleBaseline.current &&
      latestDraft.current === latestSnapshot.current.body
    ) {
      acceptLandedRead();
      // The shared document can refuse that read because a later read or a
      // peer draft already moved it on. Publishing then would save this edit
      // under the newer content hash and overwrite the newer text, so the edit
      // is set aside and the surface shows the document as it now stands.
      const shared = props.localBuffer.getSnapshot();
      if (shared.initialized && shared.body !== latestDraft.current) {
        setTextAside(next);
        edited.current(false);
        valueRevision.current += 1;
        setDraft(shared.body);
        latestDraft.current = shared.body;
        setSaveState(shared.saveState);
        return;
      }
    }
    setDraft(next);
    latestDraft.current = next;
    props.localBuffer.clearPendingDraft(localSource.current);
    props.localBuffer.publishDraft(next, localSource.current);
    editGeneration.current += 1;
    armSave();
  }

  function armSave() {
    edited.current(true);
    // Deliberately not gated on writesBlocked(): swallowing the keystroke here
    // would lose it silently when the reread lands and the sync effect
    // repaints. It arms as normal, the write seams refuse it, and the capture
    // below sets it aside when the refusal lifts.
    if (disabledRef.current === true) return;
    unsavedDraft.current = true;
    setSaveState(SAVING);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void saveNow(), AUTOSAVE_DEBOUNCE_MS);
  }

  const { workspaceId, path, localBuffer } = props;
  useEffect(() => {
    unmounted.current = false;
    const retireAfterSettlement = () => {
      localBuffer.retireCapturedDraft(localSource.current);
      localBuffer.releaseUnusedDraft();
      void localBuffer.settled().then(() => {
        localBuffer.retireCapturedDraft(localSource.current);
        localBuffer.releaseUnusedDraft();
      });
    };
    return () => {
      unmounted.current = true;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (!unsavedDraft.current) {
        if (writersLive.current > 0) {
          void writeChain.current.then(() => {
            // A replacement effect means the component is still mounted on a
            // different buffer. Its refs now belong to that version; only
            // settle this cleanup's captured buffer.
            if (activeLocalBuffer.current !== localBuffer) {
              retireAfterSettlement();
              return;
            }
            if (unsavedDraft.current) {
              unsavedDraft.current = false;
              setTextAside(latestDraft.current);
            }
            retireAfterSettlement();
          });
        } else {
          // A version-switch render can move the draft into recovery before
          // this buffer-scoped cleanup runs. Retire only this pane's work on
          // the buffer the effect captured; the replacement version may
          // already contain a peer draft.
          retireAfterSettlement();
        }
        return;
      }
      // A pending draft that cannot be written is SET ASIDE, never dropped.
      // A reread that rejects selects the error
      // branch while the refusal stays live, so this view is gone before a
      // later success can let it act on the lift. Capturing here needs nothing
      // to survive: it is the last moment this draft exists.
      const current = localBuffer.getSnapshot();
      if (
        activeLocalBuffer.current === localBuffer &&
        props.switchUnresyncedRef.current &&
        !switchReadPendingRef.current &&
        current.initialized &&
        current.contentHash === latestSnapshot.current.contentHash
      ) {
        props.switchUnresyncedRef.current = false;
      }
      const text = localBuffer.materializePendingDraft() ?? latestDraft.current;
      if (writesBlocked()) {
        unsavedDraft.current = false;
        setTextAside(text);
        retireAfterSettlement();
        return;
      }
      const operationSettlement = flushInFlight.current;
      void writeDraftNow({
        textSnapshot: text,
        captureOnFailure: true,
        releaseUnusedDraft: true,
      }).then(() => {
        if (operationSettlement) {
          void operationSettlement.then(retireAfterSettlement, retireAfterSettlement);
        } else {
          retireAfterSettlement();
        }
      });
    };
    // `disabled` is deliberately not a dep: as one it would make every flip
    // run this cleanup with the previous render's value captured, so turning
    // writes off would itself be a write. The ref carries the current value
    // to a real unmount.
  }, [workspaceId, path, localBuffer]);

  useEffect(() => {
    const flushDraft: DraftFlush = (options) => {
      if (flushInFlight.current) {
        const inFlight = flushInFlight.current;
        if (!options?.captureOnFailure) return inFlight;
        return inFlight.catch((error) => {
          captureFailedFlushUnlessSetAside();
          throw error;
        });
      }
      flushBarrier.current = true;
      const startedAfterUnmount = unmounted.current;
      props.localBuffer.materializePendingDraft();
      const localWritePending = writersLive.current > 0;
      const flush = (async () => {
        try {
          await writeChain.current;
          if (!localWritePending) await props.localBuffer.settled();
          if (flushConflict.current) {
            throw new Error("The file changed on disk while dohc saved it.");
          }
          while (
            (unsavedDraft.current || props.localBuffer.getSnapshot().dirty) &&
            !startedAfterUnmount &&
            !writesBlocked()
          ) {
            if (saveTimer.current) {
              clearTimeout(saveTimer.current);
              saveTimer.current = null;
            }
            await writeDraftNow({ rejectOnError: true, fromFlush: true });
          }
          if (options?.captureOnFailure && unsavedDraft.current) captureFailedFlush();
          if (flushConflict.current) {
            throw new Error("The file changed on disk while dohc saved it.");
          }
        } catch (error) {
          if (options?.captureOnFailure) captureFailedFlushUnlessSetAside();
          throw error;
        } finally {
          flushBarrier.current = false;
          flushInFlight.current = null;
        }
      })();
      flushInFlight.current = flush;
      return flush;
    };
    exitFlush.current = flushDraft;
    // writeDraftNow uses refs for the draft; workspace/path are stable per keyed inspector.
  }, []);

  const pendingDraftTargetRef = useRef({ workspaceId, path });
  pendingDraftTargetRef.current = { workspaceId, path };

  useEffect(
    () =>
      registerPendingEditorDraft(
        () =>
          (unsavedDraft.current || writersLive.current > 0) &&
          (exitCapturedDraft.current?.generation !== editGeneration.current ||
            exitCapturedDraft.current.text !== latestDraft.current),
        (options) => exitFlush.current(options),
        () => captureStalledExit.current(),
        () => pendingDraftTargetRef.current,
        () => activeLocalBuffer.current.getSnapshot().saveState.kind === "saved-here",
      ),
    [],
  );

  return {
    draft,
    saveState,
    setDraft: scheduleSave,
    saveNow,
    getDraft: () => latestDraft.current,
    valueRevision: valueRevision.current,
    hasUnsavedDraft: () => unsavedDraft.current,
    // Serializes a pending lazy draft, any pane's, into the text shown here.
    // Returns that text, or null when nothing was pending.
    materializeDraft: (): string | null => {
      const text = props.localBuffer.materializePendingDraft();
      if (text !== null) latestDraft.current = text;
      setDraft(latestDraft.current);
      return text;
    },
    // On focus: show another pane's newer draft before this pane edits.
    takeSharedDraft: () => {
      const owner = props.localBuffer.getPendingDraftSource();
      if (owner !== null && owner !== localSource.current) {
        props.localBuffer.materializePendingDraft();
      }
      const shared = props.localBuffer.getSnapshot();
      if (
        !shared.initialized ||
        shared.source === null ||
        shared.source === localSource.current ||
        shared.body === latestDraft.current
      ) {
        return;
      }
      latestDraft.current = shared.body;
      valueRevision.current += 1;
      edited.current(false);
      setDraft(shared.body);
      onReplaced.current?.(shared.body, "peer");
    },
  };
}
