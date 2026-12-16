import { CreationPartialError, creationPartialNotice } from "@dohc/cli/creation";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { Plus, X } from "lucide-react";
import { Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import type { NewRecordOptions } from "../CollectionPage";
import { useCollectionWriteLineage } from "../collections/recordFieldWrites";
import { FileInspector } from "../FileInspector";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf } from "../path";
import { NO_REFRESH_CAUSES, type RefreshCauses } from "../refreshCauses";
import { LazyCollectionPage } from "../shell/lazyViews";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import type { Report } from "./types";

const NOOP = () => undefined;

function documentCollectionFolder(path: string): string | null {
  if (path === "collection.yaml") return "";
  if (path.endsWith("/collection.yaml")) return path.slice(0, -"/collection.yaml".length);
  return null;
}

export function CanvasFileModal(props: {
  workspaceId: string;
  path: string;
  files: readonly WorkspaceFileEntry[];
  revision: number;
  versionEpoch: number;
  mountContentEpoch: number;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
  onOpenPath: (path: string) => void;
  onRefreshFiles?: () => void;
  onSharePath?: (path: string) => void;
  onOpenToEdit?: () => void;
  onPlaceOnCanvas?: () => void;
  onOpenSettings?: () => void;
  onClose: () => void;
}) {
  const { workspaceId, path, files, revision, versionEpoch, mountContentEpoch } = props;
  const collectionFolder = documentCollectionFolder(path);
  const collectionLineage = useCollectionWriteLineage(workspaceId);
  const [showSchema, setShowSchema] = useState(false);
  const [activeViewName, setActiveViewName] = useState<string | null>(null);
  const pendingRecordPaths = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [workspaceId]);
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
  const handleNewRecord = useCallback(
    async (
      collectionPath: string,
      created?: (record: { path: string; recordId: string }) => void,
      options: NewRecordOptions = {},
    ) => {
      const platform = bridge().platform;
      const occupied = new Set(
        [...files.map((file) => file.path), ...pendingRecordPaths.current].map((entry) =>
          entry.toLowerCase(),
        ),
      );
      const stem = options.title === undefined ? "Untitled" : pageFileStem(options.title, platform);
      const reservedPath = nextPagePath(collectionPath, stem, occupied, platform);
      const name = reservedPath.slice(collectionPath ? collectionPath.length + 1 : 0, -3);
      pendingRecordPaths.current.add(reservedPath);
      let made = false;
      const moved = () => !mountedRef.current;

      const execute = async (recordId?: string): Promise<void> => {
        const resume = recordId === undefined ? null : () => void execute(recordId);
        const shownInPage = (
          reason: string,
          retry: (() => void) | null = resume,
          partial = recordId !== undefined,
        ) =>
          options.onFailure?.({
            reason,
            retry: moved() ? null : retry,
            partial,
            ...(recordId === undefined ? {} : { recordId }),
          }) ?? false;
        const could =
          recordId === undefined
            ? "dohc could not create this record."
            : "dohc created the record file but could not finish the record.";
        if (moved()) {
          shownInPage(
            recordId === undefined
              ? "This window changed workspaces before dohc created the record."
              : `${could} This window changed workspaces first.`,
          );
          return;
        }
        let result: Awaited<ReturnType<ReturnType<typeof bridge>["createCollectionRecord"]>>;
        try {
          result = await bridge().createCollectionRecord({
            workspaceId,
            collectionPath,
            name,
            recordId,
          });
        } catch (error) {
          const words = withErrorWords(could, error);
          if (moved()) {
            shownInPage(words);
            return;
          }
          if (!shownInPage(words))
            props.report("dohc could not create a record.", error, resume ?? undefined);
          return;
        }
        if ("kind" in result) {
          const partial = result;
          for (const createdPath of partial.created) pendingRecordPaths.current.add(createdPath);
          made ||= partial.created.length > 0;
          const next =
            partial.retry.mode === "resume" ? () => void execute(partial.retry.recordId) : null;
          const shown = shownInPage(creationPartialNotice(partial), next, true);
          if (!moved() && (!shown || next === null)) {
            props.report(
              "dohc could not finish this record.",
              new CreationPartialError(partial),
              next ?? undefined,
            );
          }
          return;
        }
        pendingRecordPaths.current.add(result.path);
        made = true;
        if (result.delivery === "refused") {
          props.onRefreshFiles?.();
          const reason = result.reason ?? "The server did not accept this record.";
          const shown = shownInPage(reason);
          if (moved()) return;
          if (!shown) {
            props.report(
              reason,
              new Error(reason),
              resume ?? (() => void handleNewRecord(collectionPath, created, options)),
            );
          }
          if (options.open !== false) props.onOpenPath(result.path);
          return;
        }
        created?.(result);
        if (moved()) return;
        props.onRefreshFiles?.();
        if (options.open !== false) props.onOpenPath(result.path);
      };

      try {
        await execute();
      } finally {
        if (!made) pendingRecordPaths.current.delete(reservedPath);
      }
    },
    [files, props.onOpenPath, props.onRefreshFiles, props.report, workspaceId],
  );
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
          <Suspense fallback={null}>
            <LazyCollectionPage
              key={`${workspaceId}:${collectionFolder}:${collectionLineage}:${versionEpoch}`}
              workspaceId={workspaceId}
              collectionPath={collectionFolder}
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
        ) : (
          <FileInspector
            workspaceId={workspaceId}
            path={path}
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
