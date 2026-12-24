import type { SaveState } from "@dohc/workspace-contracts/save-state";
import type { ReactNode } from "react";
import { LazySourceCodeEditor } from "./LazySourceCodeEditor";
import { PreloadableFallback } from "./preloadableLazy";
import { ViewActions } from "./fileInspectorUi";
import type { SharedLocalDocument } from "./sharedLocalDocument";
import { PendingState } from "./ui/PendingState";
import { StateMark } from "./ui/StateMark";
import { useAutosavedTextDraft } from "./useAutosavedTextDraft";

// A text, code or JSON file's actions in its tab row: the save state and
// Share. The tab's icon already says what the file is.
export function TextViewActions(props: {
  testId: string;
  onShare?: () => void;
  controls?: ReactNode;
  saveState: SaveState;
  truncated?: boolean;
  notUtf8?: boolean;
  readOnly?: boolean;
}) {
  return (
    <ViewActions
      onShare={props.onShare}
      actions={props.controls}
      status={
        <StateMark
          testId={`${props.testId}-save-state`}
          truncate
          quietWhenCalm
          state={props.saveState}
          shown={
            props.readOnly
              ? "read-only"
              : props.notUtf8
                ? "read-only-unavailable"
                : props.truncated
                  ? "too-large"
                  : props.saveState
          }
        />
      }
    />
  );
}

export function TextEditorView({
  body,
  contentHash,
  contentRequestId,
  contentReadTicket,
  latestContentRequestId,
  refreshAfterConflict,
  testId,
  language,
  scrollLine,
  workspaceId,
  path,
  truncated,
  notUtf8,
  readOnly,
  reopenKey,
  switchReadPending,
  switchUnresyncedRef,
  localBuffer,
  onShare,
  controls,
  renderPreview,
  onScrollLineApplied,
}: {
  reopenKey?: number;
  switchReadPending: boolean;
  switchUnresyncedRef: { current: boolean };
  body: string;
  contentHash: string | null;
  contentRequestId: number;
  contentReadTicket: number;
  latestContentRequestId: number;
  refreshAfterConflict: () => void;
  testId: string;
  language: string;
  workspaceId: string;
  path: string;
  truncated?: boolean;
  notUtf8?: boolean;
  readOnly?: boolean;
  localBuffer: SharedLocalDocument;
  // Search-result landing for read-only text views: scroll the
  // pre so the matched line sits in the upper third.
  scrollLine?: number;
  onScrollLineApplied?: () => void;
  onShare?: () => void;
  // Beside Share in the tab row.
  controls?: ReactNode;
  // Shown in place of the editor, which stays mounted to keep its undo history.
  renderPreview?: (draft: string) => ReactNode;
}) {
  const locked = truncated || notUtf8 || readOnly;
  const editor = useAutosavedTextDraft({
    body,
    contentHash,
    contentRequestId,
    contentReadTicket,
    latestContentRequestId,
    refreshAfterConflict,
    workspaceId,
    path,
    disabled: locked,
    reopenKey,
    switchReadPending,
    switchUnresyncedRef,
    localBuffer,
  });
  const preview = renderPreview?.(editor.draft);
  return (
    <div data-testid={testId} className="flex min-h-0 flex-1 flex-col">
      <TextViewActions
        testId={testId}
        onShare={onShare}
        controls={controls}
        saveState={editor.saveState}
        truncated={truncated}
        notUtf8={notUtf8}
        readOnly={readOnly}
      />
      {preview}
      <div className={preview ? "hidden" : "contents"}>
        <PreloadableFallback fallback={<PendingState layout="panel" label="Loading editor…" />}>
          <LazySourceCodeEditor
            testId={`${testId}-editor`}
            value={editor.draft}
            valueRevision={editor.valueRevision}
            language={language}
            path={path}
            readOnly={locked}
            scrollLine={scrollLine}
            onScrollLineApplied={onScrollLineApplied}
            onChange={editor.setDraft}
            onSave={() => void editor.saveNow()}
          />
        </PreloadableFallback>
      </div>
    </div>
  );
}
