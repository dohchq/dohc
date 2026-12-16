import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { Plus, X } from "lucide-react";
import { Suspense, useCallback, useMemo, useState } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { useCollectionWriteLineage } from "../collections/recordFieldWrites";
import {
  documentCollectionFolder,
  useCreateCollectionRecord,
} from "../collections/useCreateCollectionRecord";
import { FileInspector } from "../FileInspector";
import { EditCopyNotice } from "../fileInspectorUi";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf } from "../path";
import { NO_REFRESH_CAUSES, type RefreshCauses } from "../refreshCauses";
import { LazyCollectionPage } from "../shell/lazyViews";
import { pathAllows } from "../shell/pathAllows";
import type { Report } from "./types";

const NOOP = () => undefined;

export function CanvasFileModal(props: {
  workspaceId: string;
  path: string;
  files: readonly WorkspaceFileEntry[];
  folders?: readonly string[];
  revision: number;
  versionEpoch: number;
  mountContentEpoch: number;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
  onOpenPath: (path: string) => void;
  onRefreshFiles?: () => unknown;
  onSharePath?: (path: string) => void;
  onOpenToEdit?: () => void;
  onPlaceOnCanvas?: () => void;
  onOpenSettings?: () => void;
  onClose: () => void;
}) {
  const { workspaceId, path, files, folders, revision, versionEpoch, mountContentEpoch } = props;
  const collectionFolder = documentCollectionFolder(path);
  const collectionLineage = useCollectionWriteLineage(workspaceId);
  const allows = pathAllows({ shareView: false }, path);
  const [showSchema, setShowSchema] = useState(false);
  const [activeViewName, setActiveViewName] = useState<string | null>(null);
  const kind = fileKindForPath(path).displayKind;
  const causes = useMemo<RefreshCauses>(
    () => ({
      ...NO_REFRESH_CAUSES,
      version: versionEpoch,
      history: revision,
      mount: mountContentEpoch,
    }),
    [versionEpoch, revision, mountContentEpoch],
  );
  const pages = useMemo(
    () =>
      kind === "markdown"
        ? files.filter((file) => fileKindForPath(file.path).displayKind === "markdown")
        : undefined,
    [files, kind],
  );
  const reportCollectionError = useCallback(
    (fallback: string, error: unknown, retry?: (() => void) | null) =>
      props.report(fallback, error, retry ?? undefined),
    [props.report],
  );
  const handleNewRecord = useCreateCollectionRecord({
    workspaceId,
    files,
    folders,
    onOpenPath: props.onOpenPath,
    onRefreshFiles: props.onRefreshFiles,
    report: reportCollectionError,
  });
  const title =
    collectionFolder !== null && !showSchema
      ? collectionFolder
        ? basenameOf(collectionFolder)
        : "Collection"
      : basenameOf(path);

  return (
    <Overlay
      onClose={props.onClose}
      panelProps={{
        ...dialogPanel(title),
        "data-testid": "canvas-file-modal",
        className:
          "dohc-elevated flex h-[min(84vh,780px)] w-[min(920px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-bg text-ink",
      }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="m-0 truncate text-sm font-semibold text-ink">{title}</h2>
          <span className="truncate text-[12px] text-subtle">{path}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {collectionFolder !== null ? (
            <button
              type="button"
              onClick={() => setShowSchema((current) => !current)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line px-2 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {showSchema ? "Collection view" : "View schema"}
            </button>
          ) : null}
          {props.onPlaceOnCanvas && collectionFolder === null ? (
            <button
              type="button"
              onClick={props.onPlaceOnCanvas}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line px-2 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <Plus size={13} aria-hidden />
              Add to canvas
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Close"
            onClick={props.onClose}
            className="grid size-7 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
          >
            <X size={16} aria-hidden />
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {collectionFolder !== null && !showSchema ? (
          <>
            {props.onOpenToEdit ? <EditCopyNotice onOpenToEdit={props.onOpenToEdit} /> : null}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <Suspense fallback={null}>
                <LazyCollectionPage
                  key={`${workspaceId}:${collectionFolder}:${collectionLineage}:${versionEpoch}`}
                  workspaceId={workspaceId}
                  collectionPath={collectionFolder}
                  readOnly={!allows.editable}
                  receivedShare={allows.received}
                  activeViewName={activeViewName}
                  onActiveViewChange={setActiveViewName}
                  onNewRecord={handleNewRecord}
                  onOpenRecord={props.onOpenPath}
                  onOpenFile={props.onOpenPath}
                  onOpenScheduleSettings={props.onOpenSettings ?? NOOP}
                  onError={(fallback, error, retry) => props.report(fallback, error, retry)}
                  onNotice={props.notice}
                  automationFocus={null}
                  onAutomationFocused={NOOP}
                />
              </Suspense>
            </div>
          </>
        ) : (
          <FileInspector
            workspaceId={workspaceId}
            path={path}
            allows={allows}
            appLookup="unknown"
            autoFocus={false}
            onButtonError={props.report}
            onButtonNotice={props.notice}
            knownMarkdownFiles={pages}
            refreshCauses={causes}
            onOpenPath={props.onOpenPath}
            {...(props.onSharePath ? { onSharePath: props.onSharePath } : {})}
            {...(props.onOpenToEdit ? { onOpenToEdit: props.onOpenToEdit } : {})}
          />
        )}
      </div>
    </Overlay>
  );
}
