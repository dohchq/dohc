import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ExcalidrawCanvasProps } from "./ExcalidrawCanvas";
import type { ReportButtonError } from "./collections/useAutomationButtons";
import {
  excalidrawPresenceTopic,
  type ExcalidrawPresenceFactory,
} from "./collab/excalidrawPresence";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import { binaryFileDataFromArtifact } from "./excalidrawAssets";
import { pointExcalidrawAtAppFonts } from "./excalidrawFonts";
import { PreloadableFallback, preloadableLazy } from "./preloadableLazy";
import { EMPTY_EXCALIDRAW_DOCUMENT, parseExcalidrawDocument } from "./excalidrawDocument";
import {
  EngineArtifactAssetsInvalidNotice,
  EngineMayHoldDocumentNotice,
  OpenExternallyButton,
  ViewActions,
} from "./fileInspectorUi";
import { TriangleAlert, X } from "lucide-react";
import { EmptyState, IconButton, SecondaryButton } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import { StateMark } from "./ui/StateMark";
import { editingStopped } from "./readOnlyReasons";
import type { SharedLocalDocument } from "./sharedLocalDocument";
import { useAutosavedTextDraft } from "./useAutosavedTextDraft";

export const LazyExcalidrawCanvas = preloadableLazy<ExcalidrawCanvasProps>(() => {
  pointExcalidrawAtAppFonts();
  return import("./ExcalidrawCanvas").then((mod) => mod.default);
});

type DrawingPaneTracker = {
  count: number;
  listeners: Set<() => void>;
};

const drawingPanesByBuffer = new WeakMap<SharedLocalDocument, DrawingPaneTracker>();

function trackerForBuffer(buffer: SharedLocalDocument): DrawingPaneTracker {
  let tracker = drawingPanesByBuffer.get(buffer);
  if (!tracker) {
    tracker = { count: 0, listeners: new Set() };
    drawingPanesByBuffer.set(buffer, tracker);
  }
  return tracker;
}

// Track how many DrawingView panes share a localBuffer so single-pane editing
// stays lazy while multi-pane local views eagerly publish and adopt peer drafts.
function useHasPeerDrawingPane(buffer: SharedLocalDocument): boolean {
  useLayoutEffect(() => {
    const tracker = trackerForBuffer(buffer);
    tracker.count += 1;
    for (const notify of tracker.listeners) notify();
    return () => {
      tracker.count = Math.max(0, tracker.count - 1);
      for (const notify of tracker.listeners) notify();
    };
  }, [buffer]);

  const subscribe = useCallback(
    (listener: () => void) => {
      const tracker = trackerForBuffer(buffer);
      tracker.listeners.add(listener);
      return () => {
        tracker.listeners.delete(listener);
      };
    },
    [buffer],
  );
  const getSnapshot = useCallback(() => trackerForBuffer(buffer).count > 1, [buffer]);
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export function DrawingView({
  body,
  contentHash,
  contentRequestId,
  contentReadTicket,
  latestContentRequestId,
  refreshAfterConflict,
  workspaceId,
  path,
  readOnly,
  receivedShare,
  autoFocus,
  truncated,
  reopenKey,
  switchReadPending,
  switchUnresyncedRef,
  onShare,
  notice,
  recoveryNotices,
  engine,
  onRetryEngineOpen,
  presenceFactory,
  localBuffer,
  onButtonError,
}: {
  body: string;
  contentHash: string | null;
  contentRequestId: number;
  contentReadTicket: number;
  latestContentRequestId: number;
  refreshAfterConflict: () => void;
  workspaceId: string;
  path: string;
  readOnly: boolean;
  receivedShare?: boolean;
  autoFocus?: boolean;
  truncated: boolean;
  reopenKey?: number;
  switchReadPending: boolean;
  switchUnresyncedRef: { current: boolean };
  onShare?: () => void;
  notice?: React.ReactNode;
  recoveryNotices: React.ReactNode;
  engine: UseEngineDoc;
  onRetryEngineOpen: () => void;
  presenceFactory?: ExcalidrawPresenceFactory | null;
  localBuffer: SharedLocalDocument;
  onButtonError?: ReportButtonError;
}) {
  const engineMode = engine.available && engine.doc !== null;
  const engineReadOnly = !engine.engineMayEdit;
  const hasPeerPane = useHasPeerDrawingPane(localBuffer);
  const editor = useAutosavedTextDraft({
    body,
    contentHash,
    contentRequestId,
    contentReadTicket,
    latestContentRequestId,
    refreshAfterConflict,
    workspaceId,
    path,
    disabled: readOnly || truncated || engineMode || engineReadOnly,
    reopenKey,
    switchReadPending,
    switchUnresyncedRef,
    localBuffer,
  });
  const blankFile = !engineMode && editor.getDraft().trim() === "";
  const [assetRefused, setAssetRefused] = useState(false);
  const [assetHydrationFailures, setAssetHydrationFailures] = useState(0);
  const [assetHydrationAttempt, setAssetHydrationAttempt] = useState(0);
  useEffect(() => {
    setAssetRefused(false);
    setAssetHydrationFailures(0);
  }, [path, engine.doc]);
  useEffect(() => {
    if (!blankFile || readOnly || truncated || engine.opening) return;
    editor.setDraft(EMPTY_EXCALIDRAW_DOCUMENT);
    // The accepted disk revision is the trigger. setDraft is intentionally
    // omitted: the autosave hook returns a fresh closure on every render.
  }, [editor.valueRevision, blankFile, readOnly, truncated, engine.opening]);
  // Local Excalidraw changes update the autosave draft but the mounted canvas
  // already owns that scene. Parse again only when a disk read replaces the
  // draft; this avoids restoring the whole scene on every pointer update.
  const document = useMemo(() => {
    if (truncated) {
      return {
        value: null,
        error: "dohc cannot open a partial sketch file.",
      };
    }
    try {
      return {
        value: parseExcalidrawDocument(blankFile ? EMPTY_EXCALIDRAW_DOCUMENT : editor.getDraft()),
        error: null,
      };
    } catch (cause) {
      return {
        value: null,
        error: cause instanceof Error ? cause.message : "The sketch file is not valid.",
      };
    }
    // valueRevision advances only when the hook accepts a new disk snapshot.
  }, [editor.valueRevision, truncated]);

  const canvasReadOnly = readOnly || engineReadOnly;
  const drawingReady = engineMode || document.value !== null;
  const editorRef = useRef(editor);
  editorRef.current = editor;
  useEffect(() => {
    if (!hasPeerPane || canvasReadOnly || engineMode) return;
    // Adopt any peer's pending lazy draft first so this pane's valueRevision
    // advances before materializing our own pending draft (if we own it).
    editorRef.current.takeSharedDraft();
    editorRef.current.materializeDraft();
  }, [hasPeerPane, canvasReadOnly, engineMode]);
  // Two panes of one drawing share a session but must not share a relay
  // presence entry: entries are keyed by client id, so a shared id makes one
  // pane's leave erase the user while the other pane is still open. Each
  // pane derives its own client id; peers merge the awareness states.
  const presencePaneId = useId();
  const presence = useMemo(() => {
    if (!engineMode || !engine.objectId || !engine.versionId || !presenceFactory) {
      return undefined;
    }
    try {
      return {
        transport: presenceFactory.transportForScope({
          kind: "workspace",
          workspaceId,
        }),
        topic: excalidrawPresenceTopic({
          workspaceId,
          versionId: engine.versionId,
          objectId: engine.objectId,
        }),
        clientId: `${presenceFactory.clientId}#${presencePaneId}`,
        displayName: presenceFactory.displayName,
      };
    } catch {
      // Presence is optional. A transport failure cannot affect the drawing.
      return undefined;
    }
  }, [engine.objectId, engine.versionId, engineMode, presenceFactory, presencePaneId, workspaceId]);
  const hydrationSession = useMemo(() => {
    if (!engineMode || !engine.doc || engine.artifactAssets.length === 0) {
      return null;
    }
    return {
      workspaceId,
      path,
      doc: engine.doc,
      descriptors: engine.artifactAssets,
      read: engine.readArtifactAsset,
    };
  }, [engine.artifactAssets, engine.doc, engine.readArtifactAsset, engineMode, path, workspaceId]);
  const activeHydrationSession = useRef(hydrationSession);
  useLayoutEffect(() => {
    activeHydrationSession.current = hydrationSession;
    return () => {
      if (activeHydrationSession.current === hydrationSession) {
        activeHydrationSession.current = null;
      }
    };
  }, [hydrationSession]);
  const hydrateAssets = useMemo<ExcalidrawCanvasProps["hydrateAssets"]>(() => {
    if (!hydrationSession) return undefined;
    const ASSET_HYDRATION_CONCURRENCY = 4;
    return async () => {
      const { descriptors, read } = hydrationSession;
      const results = new Array<BinaryFileData | null>(descriptors.length).fill(null);
      let failures = 0;
      if (activeHydrationSession.current === hydrationSession) {
        setAssetHydrationFailures(0);
      }
      let nextIndex = 0;
      const workerCount = Math.min(ASSET_HYDRATION_CONCURRENCY, descriptors.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < descriptors.length) {
          if (activeHydrationSession.current !== hydrationSession) return;
          const index = nextIndex;
          nextIndex += 1;
          const descriptor = descriptors[index]!;
          try {
            const loaded = await read(descriptor);
            if (activeHydrationSession.current !== hydrationSession) return;
            const file = binaryFileDataFromArtifact(descriptor, loaded);
            // A read that succeeds but cannot convert (a changed descriptor, a
            // mime type outside the allowlist) is still a missing image — it
            // must surface the hydration warning, not vanish silently.
            if (file) results[index] = file;
            else failures += 1;
          } catch {
            // One missing asset cannot stop the drawing or its other assets.
            failures += 1;
          }
        }
      });
      await Promise.all(workers);
      if (activeHydrationSession.current !== hydrationSession) return [];
      setAssetHydrationFailures(failures);
      return results.filter((file): file is BinaryFileData => file !== null);
    };
  }, [assetHydrationAttempt, hydrationSession]);
  const drawingChipState =
    engineMode && engine.deletedWhileEditing
      ? engine.goneCause!
      : engineMode && engine.permanentFailureWhileEditing
        ? engine.saveState
        : readOnly || (truncated && !engineMode) || engineReadOnly
          ? "read-only"
          : engineMode
            ? engine.saveState
            : editor.saveState;
  // Three reasons a drawing is read-only, named in the order they are known:
  // the share is read-only, the live session cannot take edits (its notice
  // says why), or the bounded read cut the file short.
  // A read-only status after every edit saved sets nothing aside.
  const drawingShown = engine.readOnlyWhileEditing
    ? engine.saveState.kind === "unknown" && engine.readOnlyDraftId === null
      ? "read-only"
      : "read-only-transition"
    : drawingChipState !== "read-only"
      ? drawingChipState
      : readOnly
        ? "read-only"
        : engineReadOnly
          ? "read-only-unavailable"
          : "too-large";

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg" data-testid="file-inspector">
      <ViewActions
        onShare={onShare}
        status={
          <StateMark
            testId="drawing-save-state"
            truncate
            quietWhenCalm
            slow={engine.saveSlow}
            state={drawingChipState}
            shown={drawingShown}
            // A failed history replacement freezes the drawing read-only; its
            // save error says why, as the Markdown chip does.
            title={
              engine.saveError &&
              (engine.retryReplacement ||
                (typeof drawingChipState !== "string" && drawingChipState.kind === "error"))
                ? engine.saveError
                : undefined
            }
            action={
              engine.retryReplacement
                ? { label: "Try again", run: engine.retryReplacement }
                : editingStopped(engine)
                  ? { label: "Reopen", run: onRetryEngineOpen }
                  : undefined
            }
          />
        }
      />
      {engineMode || engine.opening ? null : notice}
      {recoveryNotices}
      {engine.engineMayHoldDocument ? (
        <EngineMayHoldDocumentNotice
          onRetry={onRetryEngineOpen}
          contentShown={document.value !== null}
          details={engine.openRefusalDetail}
        />
      ) : null}
      {engine.readOnlyReason === "artifact-assets-invalid" ? (
        <EngineArtifactAssetsInvalidNotice
          workspaceId={workspaceId}
          path={path}
          onError={onButtonError}
        />
      ) : null}
      {assetRefused ? (
        <div
          className="flex items-center justify-between gap-3 border-b border-line bg-panel-2 px-4 py-2 text-xs text-warning"
          data-testid="drawing-assets-refused"
        >
          <span className="flex min-w-0 items-center gap-2">
            <TriangleAlert size={13} aria-hidden className="shrink-0" />
            <span>dohc did not add this image. Shared sketches cannot include images yet.</span>
          </span>
          <IconButton
            aria-label="Dismiss notice"
            title="Dismiss"
            onClick={() => setAssetRefused(false)}
          >
            <X size={13} aria-hidden />
          </IconButton>
        </div>
      ) : null}
      {assetHydrationFailures > 0 ? (
        <div
          className="flex items-center justify-between gap-3 border-b border-line bg-panel-2 px-4 py-2 text-xs text-warning"
          data-testid="drawing-asset-hydration-error"
        >
          <span className="flex min-w-0 items-center gap-2">
            <TriangleAlert size={13} aria-hidden className="shrink-0" />
            <span>
              dohc could not load {assetHydrationFailures}{" "}
              {assetHydrationFailures === 1 ? "image" : "images"}.
            </span>
          </span>
          <SecondaryButton
            size="row"
            className="shrink-0"
            onClick={() => setAssetHydrationAttempt((attempt) => attempt + 1)}
          >
            Try again
          </SecondaryButton>
        </div>
      ) : null}
      {engine.opening ? (
        <PendingState layout="panel" testId="view-drawing-opening" label="Loading sketch…" />
      ) : truncated && !engineMode ? (
        <EmptyState
          data-testid="view-drawing-truncated"
          title="This sketch is too large for dohc to open."
        />
      ) : drawingReady ? (
        <div
          className="relative min-h-0 flex-1 overflow-hidden"
          data-testid="view-drawing"
          onFocusCapture={canvasReadOnly || engineMode ? undefined : editor.takeSharedDraft}
          onPointerDownCapture={canvasReadOnly || engineMode ? undefined : editor.takeSharedDraft}
          onBlurCapture={
            canvasReadOnly || engineMode
              ? undefined
              : (event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    editor.materializeDraft();
                  }
                }
          }
        >
          <PreloadableFallback
            fallback={<PendingState layout="panel" label="Loading sketch…" className="h-full" />}
          >
            <LazyExcalidrawCanvas
              key={engineMode ? "engine-scene" : editor.valueRevision}
              document={document.value ?? parseExcalidrawDocument(EMPTY_EXCALIDRAW_DOCUMENT)}
              sceneDoc={engine.doc ?? undefined}
              hydrateAssets={hydrateAssets}
              presence={presence}
              readOnly={canvasReadOnly}
              receivedShare={receivedShare}
              autoFocus={autoFocus}
              onAssetRefusedChange={setAssetRefused}
              onChange={canvasReadOnly || engineMode ? undefined : editor.setDraft}
              onLazyChange={
                canvasReadOnly || engineMode || hasPeerPane ? undefined : editor.setDraft
              }
            />
          </PreloadableFallback>
        </div>
      ) : (
        <EmptyState
          data-testid="view-drawing-error"
          icon={TriangleAlert}
          tone="danger"
          title={`dohc could not open this sketch. ${document.error ?? "The sketch file is not valid."}`}
        >
          <OpenExternallyButton workspaceId={workspaceId} path={path} onError={onButtonError} />
        </EmptyState>
      )}
    </div>
  );
}
