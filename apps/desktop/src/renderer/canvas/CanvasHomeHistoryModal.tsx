import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { ArrowLeft, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { EDIT_HISTORY_EVENTS } from "../../ipc/channels";
import { matchesShortcut } from "../../shortcuts/shortcutRegistry";
import { bridge } from "../bridge";
import { dialogPanel, Overlay } from "../Overlay";
import { useHistoryPage } from "../shell/useHistoryPage";
import type { StopTarget } from "../StopAndRestoreDialog";
import { RetryRow } from "../ui/controls";
import { EngineHistoryView } from "../workbench/EngineHistory";
import { EngineMomentDiffPage, type ActiveUndoHandler } from "../workbench/EngineMomentDiffPage";
import { HistoryHiddenState } from "../workbench/HistoryPolicyStates";
import { momentDiffTabPath } from "../workbench/workbenchState";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import { topModalPanel } from "../modalFocus";

export type SelectedHistoryMoment = {
  momentId: string;
  path: string;
  restoreRequested?: boolean;
};

export function CanvasHomeHistoryModal(props: {
  workspaceId: string;
  onShowCanvas?: () => void;
  initialMoment?: SelectedHistoryMoment | null;
  /** Lists only this file's changes. */
  filePath?: string | null;
  paused?: boolean;
  beginLineageOperation: () => Promise<() => void>;
  onRestored: (momentId?: string) => void;
  // Absent where the file or dialog would open below this one.
  onOpenFile?: (path: string) => void;
  onStopAndRestore?: (target: StopTarget) => void;
  // Opens Undo run for an agent run History shows, and Undo restore for an
  // undo of one. Absent while History can't undo.
  onUndoAgentRun?: (agentRunId: string, agentName: string | null) => void;
  onUndoRestoreBatch?: (correlationId: string) => void;
  onError: (
    fallback: string,
    error: unknown,
    retry?: (() => void) | null,
    identity?: string,
    path?: string,
  ) => void;
  onSettled: (identity: string) => void;
  onClose: () => void;
}) {
  const { workspaceId, initialMoment, filePath = null } = props;
  const [selected, setSelected] = useState<SelectedHistoryMoment | null>(initialMoment ?? null);
  const issueRef = useRef(0);
  const activeUndoRef = useRef<ActiveUndoHandler | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [historyAnswer, setHistoryAnswer] = useState<object | null>(null);

  // Keep latest callbacks in a ref so parent re-renders (e.g. sync polls) never
  // re-run the initial history load or the diff's read effect.
  const callbacksRef = useRef(props);
  callbacksRef.current = props;

  const onHistoryAnswer = useCallback(() => setHistoryAnswer({}), []);
  const history = useHistoryPage(issueRef, workspaceId, onHistoryAnswer, false, filePath);
  const historyRefresh = history.refresh;

  const refresh = useCallback(() => {
    const token = ++issueRef.current;
    void historyRefresh(token).catch((error: unknown) => {
      callbacksRef.current.onError("dohc could not refresh History.", error, () => refresh());
    });
  }, [historyRefresh]);

  useEffect(() => {
    setSelected(initialMoment ?? null);
  }, [initialMoment]);

  useEffect(() => {
    refresh();
  }, [workspaceId, filePath, refresh]);

  useEffect(() => {
    const coalescer = createActivityCoalescer(() => {
      refresh();
    });
    const stop = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      coalescer.schedule();
    });
    return () => {
      coalescer.cancel();
      stop();
    };
  }, [workspaceId, refresh]);

  useEffect(() => {
    const platform = bridge().platform;
    const runUndo = (event: Event) => {
      const undo = activeUndoRef.current;
      // A dialog over History, such as Undo run, keeps the shortcut even
      // when its focus has fallen to the page.
      if (topModalPanel() !== panelRef.current) return;
      if (!undo || !undo.acceptsEvent(event)) return;
      event.preventDefault();
      void undo.run().catch((error: unknown) => {
        callbacksRef.current.onError("dohc could not undo the last History restore.", error);
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (!matchesShortcut(event, "history-restore-undo", platform)) return;
      runUndo(event);
    };
    const onMenuUndo = (event: Event) => {
      if (event.defaultPrevented) return;
      runUndo(event);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(EDIT_HISTORY_EVENTS.undo, onMenuUndo);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(EDIT_HISTORY_EVENTS.undo, onMenuUndo);
    };
  }, []);

  const beginLineageOperation = useCallback(() => callbacksRef.current.beginLineageOperation(), []);
  const openFileFromDiff = useCallback((path: string) => {
    callbacksRef.current.onClose();
    callbacksRef.current.onOpenFile?.(path);
  }, []);
  const handlePathResolved = useCallback((momentId: string, path: string | null) => {
    if (!path) return;
    setSelected((current) => {
      if (!current || current.momentId !== momentId || current.path === path) return current;
      return { ...current, path };
    });
  }, []);
  const registerActiveUndo = useCallback((handler: ActiveUndoHandler | null) => {
    activeUndoRef.current = handler;
  }, []);
  const handleRestored = useCallback(
    (restoredMomentId?: string) => {
      callbacksRef.current.onRestored(restoredMomentId);
      refresh();
    },
    [refresh],
  );
  const handleStopAndRestore = useCallback((target: StopTarget) => {
    callbacksRef.current.onStopAndRestore?.(target);
  }, []);
  const handleError = useCallback(
    (
      fallback: string,
      error: unknown,
      retry?: (() => void) | null,
      identity?: string,
      path?: string,
    ) => {
      callbacksRef.current.onError(fallback, error, retry, identity, path);
    },
    [],
  );
  const handleSettled = useCallback((identity: string) => {
    callbacksRef.current.onSettled(identity);
  }, []);
  const handleReopenRestore = useCallback((momentId: string, path: string) => {
    setSelected({ momentId, path, restoreRequested: true });
  }, []);
  const handleRestoreRequestTaken = useCallback(() => {
    setSelected((current) =>
      current && current.restoreRequested ? { ...current, restoreRequested: false } : current,
    );
  }, []);
  const handleOpenMoment = useCallback((momentId: string, filePath: string) => {
    setSelected({ momentId, path: filePath });
  }, []);

  const title = selected ? "History change" : "History";

  return (
    <Overlay
      onClose={props.onClose}
      panelRef={panelRef}
      panelProps={{
        ...dialogPanel(title),
        "data-testid": "canvas-home-history-modal",
        className:
          "dohc-elevated flex h-[min(82vh,760px)] w-[min(900px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-bg text-ink",
      }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          {selected ? (
            <button
              type="button"
              aria-label="Back to history"
              onClick={() => setSelected(null)}
              className="grid size-7 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <ArrowLeft size={16} aria-hidden />
            </button>
          ) : null}
          <h2 className="m-0 truncate text-base font-semibold text-ink">{title}</h2>
          {!selected && props.onShowCanvas && (
            <>
              <span className="text-subtle">/</span>
              <span className="text-sm text-muted">All changes</span>
              <button
                type="button"
                onClick={props.onShowCanvas}
                className="inline-flex items-center gap-1 cursor-pointer rounded-md px-2 py-1 text-sm text-muted hover:bg-hover hover:text-ink"
              >
                <ArrowLeft size={14} />
                This canvas
              </button>
            </>
          )}
        </div>
        <button
          type="button"
          aria-label="Close"
          onClick={props.onClose}
          className="grid size-7 shrink-0 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
        >
          <X size={16} aria-hidden />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {selected ? (
          <EngineMomentDiffPage
            key={selected.momentId}
            workspaceId={workspaceId}
            tabPath={momentDiffTabPath(selected.momentId)}
            onBeforeRestore={beginLineageOperation}
            onOpenFile={props.onOpenFile && openFileFromDiff}
            onOpenRulesFile={props.onOpenFile && openFileFromDiff}
            onPathResolved={handlePathResolved}
            registerActiveUndo={registerActiveUndo}
            onRestored={handleRestored}
            onStopAndRestore={props.onStopAndRestore && handleStopAndRestore}
            onError={handleError}
            onSettled={handleSettled}
            historyAnswer={historyAnswer}
            onReopenRestore={handleReopenRestore}
            restoreRequested={selected.restoreRequested === true}
            onRestoreRequestTaken={handleRestoreRequestTaken}
            onOpenMoment={handleOpenMoment}
            onUndoAgentRun={props.onUndoAgentRun}
            onUndoRestoreBatch={props.onUndoRestoreBatch}
          />
        ) : history.policyError ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <HistoryHiddenState
              result={history.policyError}
              testId="canvas-history-policy-unreadable"
              onOpenFile={props.onOpenFile && openFileFromDiff}
              onRetry={refresh}
            />
          </div>
        ) : history.page ? (
          <EngineHistoryView
            entries={history.page.entries}
            scope={
              filePath === null
                ? null
                : { pathPrefix: filePath, label: fileDisplayName(filePath), file: true }
            }
            hasMore={history.page.nextCursor !== null}
            loadingMore={history.loadingMore}
            onLoadMore={() => {
              void history.loadMore().catch((error: unknown) => {
                callbacksRef.current.onError("dohc could not load earlier History.", error);
              });
            }}
            onOpenMoment={handleOpenMoment}
            {...(props.onUndoAgentRun ? { onUndoAgentRun: props.onUndoAgentRun } : {})}
            {...(props.onUndoRestoreBatch ? { onUndoRestoreBatch: props.onUndoRestoreBatch } : {})}
            unavailableSources={history.page.unavailableSources}
            omittedSources={history.page.omittedSources}
            onRetry={refresh}
            paused={props.paused}
          />
        ) : history.readState === "failed" ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <RetryRow testId="canvas-history-retry" onRetry={refresh}>
              dohc could not read History.
            </RetryRow>
          </div>
        ) : history.readState === "updating" ? (
          <div className="flex flex-1 items-center justify-center p-6" role="status">
            <RetryRow testId="canvas-history-updating" onRetry={refresh}>
              History is updating…
            </RetryRow>
          </div>
        ) : (
          <div
            className="flex flex-1 items-center justify-center p-6 text-sm text-muted"
            role="status"
          >
            Loading history…
          </div>
        )}
      </div>
    </Overlay>
  );
}
