import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { MessageSquare, Plus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import type { ExcalidrawPresenceFactory } from "../collab/excalidrawPresence";
import type { AutomationFocus } from "../collections/AutomationsPanel";
import type { CollectionTableView } from "../collectionTableViews";
import { useCollectionWriteLineage } from "../collections/recordFieldWrites";
import {
  documentCollectionFolder,
  useCreateCollectionRecord,
} from "../collections/useCreateCollectionRecord";
import { EditCopyNotice } from "../fileInspectorUi";
import type { HeadingTarget } from "../MarkdownView";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf, dirnameOf, isDatasetDescriptor } from "../path";
import { NO_REFRESH_CAUSES, type RefreshCauses } from "../refreshCauses";
import { LazyCollectionPage, LazyTransactionalCollection } from "../shell/lazyViews";
import { pathAllows } from "../shell/pathAllows";
import { PreloadableFallback } from "../preloadableLazy";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { FileCommentsColumn, useFileCommentThreads } from "./CanvasFileComments";
import { CanvasFileInspector } from "./useHtmlAppCheck";
import { canvasFolderLabel, canvasPages } from "./canvasPages";
import type { Report } from "./types";

const NOOP = () => undefined;

/** A Notice's ask to show an automation in the ⚡ panel of the Collection file at `path`, on the List `tableId` names. */
export type CanvasAutomationFocus = AutomationFocus & { path: string; tableId: string | null };

export function CanvasFileModal(props: {
  workspaceId: string;
  path: string;
  files: readonly WorkspaceFileEntry[];
  folders?: readonly string[];
  // Canvas folder → canvas title, to name a canvas folder in words.
  canvasTitles?: ReadonlyMap<string, string>;
  revision: number;
  versionEpoch: number;
  mountContentEpoch: number;
  // Who else is in a note or drawing, over the home's relay. Null when signed out or without a relay.
  presence?: ExcalidrawPresenceFactory | null;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
  onOpenPath: (path: string, heading?: HeadingTarget) => void;
  // Where in the page to open, from a section link.
  headingTarget?: HeadingTarget;
  onRefreshFiles?: () => unknown;
  onSharePath?: (path: string) => void;
  onOpenToEdit?: () => void;
  onPlaceOnCanvas?: () => void;
  onOpenSettings?: () => void;
  automationFocus?: CanvasAutomationFocus | null;
  onAutomationFocused?: () => void;
  onClose: () => void;
}) {
  const { workspaceId, path, files, folders, revision, versionEpoch, mountContentEpoch } = props;
  const collectionFolder = documentCollectionFolder(path);
  // A Data Collection's descriptor opens as its List. A received copy keeps the file view.
  // A file that only shares the name, or a descriptor no Collection reads, stays a file.
  const [notList, setNotList] = useState(false);
  const list = isDatasetDescriptor(path) && !isSharedWithMePath(path) && !notList;
  const [listTitle, setListTitle] = useState<string | null>(null);
  const collectionLineage = useCollectionWriteLineage(workspaceId);
  const allows = pathAllows({ shareView: false }, path);
  const [showSchema, setShowSchema] = useState(false);
  // A Notice's automation shows in the Collection view, not in its source.
  const focusSeq = props.automationFocus?.seq;
  useEffect(() => {
    if (focusSeq !== undefined) setShowSchema(false);
  }, [focusSeq]);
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
  const { canvasTitles } = props;
  const pages = useMemo(
    () => (kind === "markdown" ? canvasPages(files, folders, path, canvasTitles) : undefined),
    [files, folders, path, canvasTitles, kind],
  );
  const where = canvasFolderLabel(dirnameOf(path), canvasTitles);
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
  // A file in the window gets its comments; a List or a Collection does not,
  // and a received file keeps no records here.
  const commentable = !list && collectionFolder === null && !allows.mounted;
  const threads = useFileCommentThreads({ workspaceId, path, enabled: commentable });
  const commentCount = threads.ready?.comments.length ?? 0;
  // Opens by itself when the file opens with comments, never later.
  const [comments, setComments] = useState<{ path: string; open: boolean } | null>(null);
  useEffect(() => {
    if (threads.ready && comments?.path !== path)
      setComments({ path, open: threads.ready.comments.length > 0 });
  }, [comments?.path, path, threads.ready]);
  const showComments = commentable && comments?.path === path && comments.open;
  const setShowComments = useCallback((open: boolean) => setComments({ path, open }), [path]);
  const openComments = useCallback(() => setShowComments(true), [setShowComments]);
  const closeComments = useCallback(() => setShowComments(false), [setShowComments]);
  const title =
    list && !showSchema
      ? (listTitle ?? (basenameOf(dirnameOf(path)) || "List"))
      : collectionFolder !== null && !showSchema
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
          <span className="truncate text-[12px] text-subtle">
            {where !== undefined ? [where, basenameOf(path)].filter(Boolean).join("/") : path}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {list && showSchema ? (
            <button
              type="button"
              onClick={() => setShowSchema(false)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line px-2 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              Back to list
            </button>
          ) : null}
          {collectionFolder !== null ? (
            <button
              type="button"
              onClick={() => setShowSchema((current) => !current)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line px-2 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {showSchema ? "Collection view" : "View schema"}
            </button>
          ) : null}
          {commentable ? (
            <button
              type="button"
              data-testid="file-comments-toggle"
              aria-pressed={showComments}
              onClick={() => setShowComments(!showComments)}
              className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line px-2 text-[12px] transition-colors hover:bg-hover hover:text-ink ${showComments ? "bg-selected text-ink" : "text-muted"}`}
            >
              <MessageSquare size={13} aria-hidden />
              Comments
              {commentCount > 0 ? <span className="tabular-nums">{commentCount}</span> : null}
            </button>
          ) : null}
          {props.onPlaceOnCanvas && collectionFolder === null && !list ? (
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
        {list ? (
          // Stays mounted under the source view, so Back to list keeps the person's List and view.
          <div
            hidden={showSchema}
            className={`${showSchema ? "hidden" : "flex"} min-h-0 flex-1 flex-col overflow-hidden`}
          >
            <DatasetList
              workspaceId={workspaceId}
              path={path}
              report={props.report}
              notice={props.notice}
              // Open source in Manage list asks for this file: show it here, as a List widget opens it.
              onOpenPath={(target) =>
                target === path ? setShowSchema(true) : props.onOpenPath(target)
              }
              onOpenSettings={props.onOpenSettings ?? NOOP}
              onTitle={setListTitle}
              onNotList={() => setNotList(true)}
              automationFocus={props.automationFocus ?? null}
              onAutomationFocused={props.onAutomationFocused ?? NOOP}
            />
          </div>
        ) : null}
        {list && !showSchema ? null : collectionFolder !== null && !showSchema ? (
          <>
            {props.onOpenToEdit ? <EditCopyNotice onOpenToEdit={props.onOpenToEdit} /> : null}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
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
                automationFocus={props.automationFocus ?? null}
                onAutomationFocused={props.onAutomationFocused ?? NOOP}
              />
            </div>
          </>
        ) : (
          <div className="relative flex min-h-0 flex-1 overflow-hidden">
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <CanvasFileInspector
                workspaceId={workspaceId}
                path={path}
                allows={allows}
                siteRevision={revision}
                autoFocus={false}
                onButtonError={props.report}
                onButtonNotice={props.notice}
                knownMarkdownFiles={pages}
                refreshCauses={causes}
                drawingCollaboration={props.presence}
                onOpenPath={props.onOpenPath}
                {...(props.headingTarget ? { headingTarget: props.headingTarget } : {})}
                {...(props.onSharePath ? { onSharePath: props.onSharePath } : {})}
                {...(props.onOpenToEdit ? { onOpenToEdit: props.onOpenToEdit } : {})}
              />
            </div>
            {/* Stays mounted while closed, so a highlight in the page can open it. */}
            {commentable ? (
              <div hidden={!showComments} className={showComments ? "contents" : "hidden"}>
                <FileCommentsColumn
                  workspaceId={workspaceId}
                  path={path}
                  threads={threads}
                  report={props.report}
                  onOpenPath={props.onOpenPath}
                  onOpen={openComments}
                  onClose={closeComments}
                />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </Overlay>
  );
}

// The List a Data Collection's descriptor names, as a List widget shows it,
// with its view kept here rather than in a placement.
function DatasetList(props: {
  workspaceId: string;
  path: string;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
  onOpenPath: (path: string) => void;
  onOpenSettings: () => void;
  onTitle: (title: string) => void;
  onNotList: () => void;
  automationFocus: CanvasAutomationFocus | null;
  onAutomationFocused: () => void;
}) {
  const { workspaceId, path, onNotList } = props;
  // An archived List still opens, so its Owner can restore it.
  const described = useWorkspaceQuery(useWorkspaceSession(), {
    key: "list:" + path,
    load: () =>
      bridge().dataset({
        workspaceId,
        datasetPath: path,
        action: "describe",
        includeArchived: true,
      }),
  });
  // Only a descriptor no Collection reads becomes a file. Other failures, such as a
  // synced home that is offline, keep the List with Try again.
  const notList = isNotList(described.error);
  useEffect(() => {
    if (notList) onNotList();
  }, [notList, onNotList]);
  const dataset = described.value?.kind === "description" ? described.value.dataset : null;
  const tables = dataset?.tables;
  const { automationFocus } = props;
  const [selected, setSelected] = useState<string | null>(automationFocus?.tableId ?? null);
  // A view names its table's fields, so each List starts from its plain table.
  const [view, setView] = useState(tableView);
  // A Notice's automation opens on the List whose panel lists it.
  useEffect(() => {
    const next = automationFocus?.tableId;
    if (!next || next === selected) return;
    setSelected(next);
    setView(tableView());
  }, [automationFocus?.seq]);
  const table = tables?.find((entry) => entry.tableId === selected) ?? tables?.[0];
  if (!table)
    return (described.value === undefined && !described.error) || notList ? (
      <p role="status" className="m-auto text-[13px] text-muted">
        Opening list…
      </p>
    ) : (
      <ListUnavailable retry={described.retry} />
    );
  return (
    <>
      {tables && tables.length > 1 ? (
        <div
          role="tablist"
          aria-label="Lists"
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-3 py-1.5 text-[12px]"
        >
          {tables.map((entry) => (
            <button
              key={entry.tableId}
              type="button"
              role="tab"
              aria-selected={entry.tableId === table.tableId}
              onClick={() => {
                setSelected(entry.tableId);
                setView(tableView());
              }}
              className={`rounded px-2 py-0.5 transition-colors ${entry.tableId === table.tableId ? "bg-selected font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}
            >
              {entry.name || "List"}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PreloadableFallback fallback={<p role="status">Opening list…</p>}>
          <LazyTransactionalCollection
            key={table.tableId}
            workspaceId={workspaceId}
            datasetPath={path}
            expectedDatasetId={dataset?.datasetId}
            tableId={table.tableId}
            placementView={{ value: view, change: setView }}
            onError={props.report}
            onTitle={props.onTitle}
            onNotice={props.notice}
            onOpenFile={props.onOpenPath}
            onFormCreated={NOOP}
            onOpenScheduleSettings={props.onOpenSettings}
            {...(automationFocus &&
            (automationFocus.tableId === null || automationFocus.tableId === table.tableId)
              ? { automationFocus, onAutomationFocused: props.onAutomationFocused }
              : {})}
          />
        </PreloadableFallback>
      </div>
    </>
  );
}

// The host's refusal for a path whose descriptor no Collection reads.
const isNotList = (error: unknown) =>
  error instanceof Error && /(?:^|: Error: )Collection reference broken: /.test(error.message);

function tableView(): CollectionTableView {
  return {
    viewId: crypto.randomUUID(),
    name: "table",
    kind: "table",
    search: "",
    filters: [],
    sort: null,
  };
}

function ListUnavailable(props: { retry: () => Promise<void> }) {
  return (
    <div className="m-auto flex flex-col items-center gap-2 text-[13px] text-muted">
      <p role="status">Couldn’t open this list.</p>
      <button
        type="button"
        onClick={() => void props.retry()}
        className="inline-flex h-7 cursor-pointer items-center rounded-md border border-line px-2 text-[12px] text-ink hover:bg-hover"
      >
        Try again
      </button>
    </div>
  );
}
