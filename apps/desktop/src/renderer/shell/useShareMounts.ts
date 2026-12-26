import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefreshShareMountsResult, WorkspaceSummary } from "../../ipc/bridgeContract";
import {
  shareNoticePaths,
  shareUnjournalableRow,
  shareUnjournalableTitle,
} from "../shareUnjournalableNotice";
import { bridge } from "../bridge";
import { SHELL_ERROR_MAX_CHARS, type ShellErrorKind, type ReportShellFailure } from "./useShellError";
import {shareRefreshSummary} from "./shareProjection";

// A mount keeps its refresh records where every shared view does, in its own
// .dohc/local/share-refresh, so the person finds this one under its label.
const collisionRecordPath = (label: string) =>
  `shared-with-me/${label}/.dohc/local/share-refresh/share-collision-record.json`;
const collisionRecordRefusal = (shareId: string) => `share-mount-collision-record:${shareId}`;
const keptPathsNotice = (shareId: string) => `share-mount-kept-paths:${shareId}`;
const collisionRecordSetAside = (shareId: string) =>
  `share-mount-collision-record-set-aside:${shareId}`;
// A share whose refresh files its own refusal row.
const refusedOnItsRow = (row: RefreshShareMountsResult["results"][number]) =>
  row.status === "failed" && row.errorKind === "collision-record";

export function useShareMounts(
  workspaceId: string,
  workspaceShareMounts: NonNullable<WorkspaceSummary["shareMounts"]>,
  refreshWorkspaceRegistry: () => Promise<WorkspaceSummary[]>,
  refreshFiles: () => Promise<unknown>,
  reportShellError: (
    fallback: string,
    error: unknown,
    retry?: (() => void) | null,
    kind?: ShellErrorKind,
  ) => void,
  showSuccessNotice: (message: string, undo?: () => void, kind?: ShellErrorKind) => void,
  reportShellFailure: ReportShellFailure,
  clearIdentity: (identity: string) => void,
  clearKind: (...kinds: ShellErrorKind[]) => void,
) {
  // Share mounts: the registry is loaded once at boot, so the shell owns a
  // live copy of this workspace's mounts — reloaded after every mount /
  // unmount / refresh — otherwise the poll gate and unmount lookups would
  // run against a stale boot-time snapshot.
  const [shareMounts, setShareMounts] = useState(workspaceShareMounts);
  // Bumped whenever a share pull changed files: mounted content has no host
  // history, so the open-file refresh key needs its own signal or an open
  // mounted tab keeps showing pre-pull content.
  const [mountContentEpoch, setMountContentEpoch] = useState(0);
  // Ref mirror so reloads diff against the current set without making the
  // state updater side-effectful (StrictMode replays updaters).
  const shareMountsRef = useRef(shareMounts);
  shareMountsRef.current = shareMounts;
  // A slower reload must not restore a removed mount.
  const shareMountsToken = useRef(0);
  const commitShareMounts = useCallback(
    (next: NonNullable<WorkspaceSummary["shareMounts"]>) => {
      if (next === shareMountsRef.current) return;
      // A removed share has no refresh left to end its refusal row.
      for (const mount of shareMountsRef.current) {
        if (!next.some((candidate) => candidate.shareId === mount.shareId)) {
          clearIdentity(collisionRecordRefusal(mount.shareId));
          clearIdentity(keptPathsNotice(mount.shareId));
        }
      }
      setShareMounts(next);
    },
    [clearIdentity],
  );
  const reloadShareMounts = useCallback(async () => {
    const token = ++shareMountsToken.current;
    try {
      const workspaces = await refreshWorkspaceRegistry();
      if (token !== shareMountsToken.current) return;
      const entry = workspaces.find((candidate) => candidate.workspaceId === workspaceId);
      commitShareMounts(entry?.shareMounts ?? []);
    } catch {
      // Keep the last known set; the next reload corrects it.
    }
  }, [commitShareMounts, refreshWorkspaceRegistry, workspaceId]);

  const announcedRefreshToken = useRef(0);
  // Every refresh, polled or not, may file or end a share's refusal row, so
  // only the newest one to start writes it.
  const rowsRefreshToken = useRef(0);
  const refreshShareMountsRef = useRef<(announce?: boolean) => Promise<void>>(
    async () => undefined,
  );
  // A share's refusal or warning row is its toast. A refresh the person
  // starts toasts it every time; a polled refresh toasts it only when its row
  // is new. Every refresh reports its completed rebuilds, even if a later
  // refresh has already finished. Returns whether it filed a warning row.
  const reportCollisionRecords = useCallback(
    (results: RefreshShareMountsResult["results"], announce: boolean, newest: boolean) => {
      let warned = false;
      for (const row of results) {
        if (newest && refusedOnItsRow(row)) {
          // The record keeps the person's own files apart while dohc can't
          // read it, so its row has no ×.
          reportShellFailure({
            message:
              `dohc did not update ${row.label} because it could not read ${collisionRecordPath(row.label)}. ` +
              "It keeps a refresh from replacing your own files.",
            retry: () => void refreshShareMountsRef.current(true),
            noDismiss: true,
            kind: "share-collision-record",
            identity: collisionRecordRefusal(row.shareId),
            ...(announce ? {} : { repeat: true }),
          });
        } else if (newest && row.status !== "failed" && row.status !== "damaged") {
          clearIdentity(collisionRecordRefusal(row.shareId));
        }
        if (
          newest &&
          (row.status === "updated" || row.status === "unchanged" || row.status === "ended")
        ) {
          const paths = row.status === "ended" ? [] : (row.unjournalablePaths ?? []);
          if (paths.length === 0) {
            clearIdentity(keptPathsNotice(row.shareId));
          } else {
            warned = true;
            const { message, details } = shareUnjournalableRow(paths, SHELL_ERROR_MAX_CHARS);
            reportShellFailure({
              title: shareUnjournalableTitle(paths, row.label),
              message,
              ...(details.length ? { details } : {}),
              identity: keptPathsNotice(row.shareId),
              tone: "warning",
              retry: () => void refreshShareMountsRef.current(true),
              paths: shareNoticePaths(paths).map((path) => `shared-with-me/${row.label}/${path}`),
              noDismiss: true,
              ...(announce ? {} : { repeat: true }),
            });
          }
        }
        if (row.collisionRecordQuarantined) {
          warned = true;
          reportShellFailure({
            message:
              `dohc could not read its list of files that share a path with ${row.label}. ` +
              "Your files stay separate.",
            identity: collisionRecordSetAside(row.shareId),
            tone: "warning",
          });
        }
      }
      return warned;
    },
    [clearIdentity, reportShellFailure],
  );
  const refreshShareMounts = useCallback(
    async (announce = false) => {
      const token = announce ? ++announcedRefreshToken.current : null;
      const newest = () => token !== null && token === announcedRefreshToken.current;
      const rowsToken = ++rowsRefreshToken.current;
      let results: RefreshShareMountsResult["results"];
      let abortMessage: RefreshShareMountsResult["abortMessage"];
      try {
        ({ results, abortMessage } = await bridge().refreshShareMounts({ workspaceId }));
      } catch (error) {
        if (newest())
          reportShellError("dohc could not refresh shares.", error, null, "share-refresh");
        return;
      }
      const wroteRows = rowsToken === rowsRefreshToken.current;
      const warned = reportCollisionRecords(results, announce, wroteRows);
      const changed = results.reduce((sum, row) => sum + row.changedPaths, 0);
      if (changed > 0) {
        setMountContentEpoch((epoch) => epoch + 1);
        await refreshFiles().catch(() => undefined);
      }
      if (results.some((row) => row.status === "ended")) void reloadShareMounts();
      if (!newest()) return;
      if (abortMessage !== undefined) {
        reportShellError(
          "dohc could not refresh shares.",
          new Error(abortMessage),
          null,
          "share-refresh",
        );
        return;
      }
      // A share dohc cannot read or did not refresh is a failure the person
      // has to see. Each refresh's summary replaces the last one's row, so a
      // clean refresh clears an earlier failure. When every share refused on
      // its own row, those rows answer, and no summary repeats them.
      if (wroteRows && results.length > 0 && results.every(refusedOnItsRow)) {
        clearKind("share-refresh");
        return;
      }
      const summary = shareRefreshSummary(results);
      if (results.some((row) => row.status === "failed")) {
        reportShellError(
          summary,
          null,
          () => void refreshShareMountsRef.current(true),
          "share-refresh",
        );
      } else if (results.some((row) => row.status === "damaged")) {
        reportShellError(summary, null, null, "share-refresh");
      } else if (warned) {
        // A warning row is this refresh's toast, so the summary goes into
        // Notices without one. Ending the last summary first keeps its open
        // toast from coming back after the warning's.
        clearKind("share-refresh");
        reportShellFailure({
          message: summary,
          tone: "success",
          kind: "share-refresh",
          quiet: true,
        });
      } else {
        showSuccessNotice(summary, undefined, "share-refresh");
      }
    },
    [
      workspaceId,
      refreshFiles,
      reportShellError,
      showSuccessNotice,
      reportShellFailure,
      reloadShareMounts,
      reportCollisionRecords,
      clearKind,
    ],
  );
  refreshShareMountsRef.current = refreshShareMounts;

  // DesktopRoot owns the live registry snapshot above this keyed shell. A
  // switch consumes that snapshot without another full-registry IPC; registry
  // change events and explicit writers refresh it at the root.
  useEffect(() => {
    shareMountsToken.current += 1;
    commitShareMounts(workspaceShareMounts);
  }, [commitShareMounts, workspaceShareMounts]);


  // A failed removal's Try again runs against the mounts the shell holds at
  // that moment, so a share removed meanwhile is not looked up stale.
  const unmountShareRef = useRef<(path: string) => Promise<void>>(async () => undefined);
  const unmountShare = useCallback(
    async (path: string) => {
      const label = path.split("/")[1] ?? "";
      const mount = shareMounts.find((m) => m.label === label);
      if (!mount) return;
      let folderLeft = false;
      try {
        const result = await bridge().unmountShare({
          workspaceId,
          shareId: mount.shareId,
        });
        folderLeft = result?.folderLeft === true;
      } catch (error) {
        reportShellError(
          "dohc could not remove this share.",
          error,
          () => void unmountShareRef.current(path),
        );
        return;
      }
      await refreshFiles().catch(() => undefined);
      void reloadShareMounts();
      // The record went but its folder stayed, because its label is not one
      // this app would ever address a folder through. The files are still on
      // disk, so say where they are and leave the choice to the user.
      showSuccessNotice(
        folderLeft
          ? `Removed ${label} from this workspace. Its folder stays in shared-with-me/, so delete it if you do not need it.`
          : `Removed ${label} from this workspace.`,
      );
    },
    [
      workspaceId,
      shareMounts,
      refreshFiles,
      reportShellError,
      showSuccessNotice,
      reloadShareMounts,
    ],
  );

  unmountShareRef.current = unmountShare;

  return useMemo(
    () => ({
      shareMounts,
      mountContentEpoch,
      reloadShareMounts,
      refreshShareMounts,
      unmountShare,
    }),
    [
      shareMounts,
      mountContentEpoch,
      reloadShareMounts,
      refreshShareMounts,
      unmountShare,
    ],
  );
}
