import { CreationPartialError, creationPartialNotice } from "@dohc/cli/creation";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { isPathTaken, shouldRecheckShareAccess, withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import type { NewRecordOptions } from "../CollectionPage";
import { holdUnsentWrite } from "../pendingEditorDrafts";
import { nextPagePath, pageFileStem, pathsInFolder } from "../workbench/new-file-name";

export function documentCollectionFolder(path: string): string | null {
  if (!path.endsWith("/collection.yaml")) return null;
  const folder = path.slice(0, -"/collection.yaml".length);
  return folder.length > 0 ? folder : null;
}

export function useCreateCollectionRecord(params: {
  workspaceId: string;
  files: readonly WorkspaceFileEntry[];
  folders?: readonly string[];
  onOpenPath: (path: string) => void;
  onRefreshFiles?: () => unknown;
  report: (fallback: string, error: unknown, retry?: (() => void) | null) => void;
  isShareView?: boolean;
  shareViewWritable?: boolean;
  shareWriteRefusal?: string;
  checkShareAccess?: () => Promise<unknown>;
}) {
  const {
    workspaceId,
    files,
    folders,
    onOpenPath,
    onRefreshFiles,
    report,
    isShareView = false,
    shareViewWritable = true,
    shareWriteRefusal = "This share does not have Edit access.",
    checkShareAccess,
  } = params;

  const pendingRecordPaths = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const writableRef = useRef(shareViewWritable);
  writableRef.current = shareViewWritable;
  const refusalRef = useRef(shareWriteRefusal);
  refusalRef.current = shareWriteRefusal;
  const checkShareAccessRef = useRef(checkShareAccess);
  checkShareAccessRef.current = checkShareAccess;

  useLayoutEffect(() => {
    mountedRef.current = true;
    pendingRecordPaths.current.clear();
    return () => {
      mountedRef.current = false;
    };
  }, [workspaceId]);

  useEffect(() => {
    if (pendingRecordPaths.current.size === 0) return;
    const listed = new Set(files.map((file) => file.path.toLowerCase()));
    for (const pending of pendingRecordPaths.current) {
      if (listed.has(pending.toLowerCase())) pendingRecordPaths.current.delete(pending);
    }
  }, [files]);

  const create = useCallback(
    async (
      collectionPath: string,
      created?: (record: { path: string; recordId: string }) => void,
      options: NewRecordOptions = {},
    ) => {
      const platform = bridge().platform;
      const stem = options.title === undefined ? "Untitled" : pageFileStem(options.title, platform);
      const moved = () => !mountedRef.current;
      // Closing the list while its folder is read must not lose the record.
      const alreadyMoved = moved();
      const release = holdUnsentWrite();
      // A received share lists its own files, not the ones on this disk.
      const inFolder = isShareView ? [] : await pathsInFolder(workspaceId, collectionPath);
      const reserve = () => {
        const occupied = new Set(
          [
            ...files.map((file) => file.path),
            ...(folders ?? []),
            ...inFolder,
            ...pendingRecordPaths.current,
          ].map((entry) => entry.toLowerCase()),
        );
        const path = nextPagePath(collectionPath, stem, occupied, platform);
        pendingRecordPaths.current.add(path);
        return path;
      };
      let reservedPath = reserve();
      let made = false;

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
        if (recordId === undefined ? alreadyMoved : moved()) {
          shownInPage(
            recordId === undefined
              ? "This window changed workspaces before dohc created the record."
              : `${could} This window changed workspaces first.`,
          );
          return;
        }
        if (isShareView && !writableRef.current) {
          const message = refusalRef.current;
          if (!shownInPage(message)) report(message, new Error(message), resume);
          return;
        }
        let result: Awaited<ReturnType<ReturnType<typeof bridge>["createCollectionRecord"]>>;
        try {
          result = await bridge().createCollectionRecord({
            workspaceId,
            collectionPath,
            name: reservedPath.slice(collectionPath ? collectionPath.length + 1 : 0, -3),
            recordId,
          });
        } catch (error) {
          // A file or folder `files` doesn't have yet can hold the name.
          if (recordId === undefined && !moved() && isPathTaken(error)) {
            reservedPath = reserve();
            return execute();
          }
          const words = withErrorWords(could, error);
          try {
            if (!moved() && isShareView && shouldRecheckShareAccess(error)) {
              await checkShareAccessRef.current?.();
            }
          } catch {
            /* Reported below. */
          }
          if (moved()) {
            shownInPage(words);
            return;
          }
          if (isShareView && !writableRef.current) {
            const message = refusalRef.current;
            if (!shownInPage(message)) report(message, new Error(message), resume);
          } else if (!shownInPage(words)) {
            report("dohc could not create a record.", error, resume);
          }
          return;
        }
        release();
        if ("kind" in result) {
          const partial = result;
          for (const createdPath of partial.created) pendingRecordPaths.current.add(createdPath);
          made ||= partial.created.length > 0;
          const next =
            partial.retry.mode === "resume" ? () => void execute(partial.retry.recordId) : null;
          const shown = shownInPage(creationPartialNotice(partial), next, true);
          if (!moved() && (!shown || next === null)) {
            report("dohc could not finish this record.", new CreationPartialError(partial), next);
          }
          return;
        }
        pendingRecordPaths.current.add(result.path);
        made = true;
        if (result.delivery === "refused") {
          if (!moved()) {
            try {
              await onRefreshFiles?.();
            } catch (error) {
              if (!moved()) report("dohc could not refresh workspace files.", error);
            }
          }
          if (!moved() && isShareView) {
            try {
              await checkShareAccessRef.current?.();
            } catch {
              /* The refusal says why. */
            }
          }
          const restricted = !moved() && isShareView && !writableRef.current;
          const reason = restricted
            ? refusalRef.current
            : (result.reason ?? "The server did not accept this record.");
          const shown = shownInPage(reason);
          if (moved()) return;
          if (!shown) {
            report(
              reason,
              new Error(reason),
              restricted ? null : (resume ?? (() => void create(collectionPath, created, options))),
            );
          }
          if (options.open !== false) onOpenPath(result.path);
          return;
        }
        created?.(result);
        if (moved()) return;
        try {
          await onRefreshFiles?.();
        } catch (error) {
          if (!moved()) report("dohc could not refresh workspace files.", error);
        }
        if (moved()) return;
        if (options.open !== false) onOpenPath(result.path);
      };

      try {
        await execute();
      } finally {
        release();
        if (!made) pendingRecordPaths.current.delete(reservedPath);
      }
    },
    [files, folders, isShareView, onOpenPath, onRefreshFiles, report, workspaceId],
  );

  return create;
}
