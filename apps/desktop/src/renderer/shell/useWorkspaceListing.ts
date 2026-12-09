import {
  sameVisibilityPolicy,
  type VisibilityPolicyRule,
} from "@dohc/security-contract/visibility-policy";
import { useCallback, useMemo, useRef, useState } from "react";
import type { WorkspaceFileEntry, WorkspaceListingVisibility } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { indexFileListing } from "../workbench/file-listing-index";
import { pruneMissingRestoredTabs, type WorkbenchState } from "../workbench/workbenchState";

type ListingVisibility = {
  status: WorkspaceListingVisibility["status"];
  rules: readonly VisibilityPolicyRule[];
};
const unavailableVisibility: ListingVisibility = { status: "unavailable", rules: [] };

export function useWorkspaceListing(workspaceId: string) {
  const workspaceToken = useRef({ workspaceId, visibilityGeneration: 0 });
  if (workspaceToken.current.workspaceId !== workspaceId)
    workspaceToken.current = { workspaceId, visibilityGeneration: 0 };
  const token = workspaceToken.current;
  const [visibilitySnapshot, setVisibility] = useState({ token, verdict: unavailableVisibility });
  const visibility =
    visibilitySnapshot.token === token ? visibilitySnapshot.verdict : unavailableVisibility;
  const invalidateVisibility = useCallback(() => {
    if (workspaceToken.current !== token) return;
    token.visibilityGeneration += 1;
    setVisibility({ token, verdict: unavailableVisibility });
  }, [token]);
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  // An empty workspace also lists zero files, so freshness needs its own flag.
  // A completed main-process cache hit can paint the explorer immediately,
  // but restored-tab reconciliation must wait for an independent disk walk.
  const [filesRevalidated, setFilesRevalidated] = useState(false);
  const [folders, setFolders] = useState<string[]>([]);
  // The listing on screen, read when an answer commits.
  const shownListing = useRef({ files, folders });
  const fileIndex = useMemo(() => indexFileListing(files), [files]);
  const { presentPaths } = fileIndex;

  // Latest-wins: fourteen call sites issue listings — mount, the watcher,
  // imports, restores, the share pull — and they can resolve out of order. An
  // older snapshot committing last would show a stale tree and make the
  // reconciliation below read a live file as deleted.
  //
  // Supersession is decided when a response commits, not when it is issued. A
  // newer request that is merely in flight has not answered anything yet, and
  // if it fails it never will: dropping this answer for it would leave the
  // explorer empty after a failed refresh, with nothing to retry it. So an
  // older answer fills an unanswered UI, and the newer one supersedes it when
  // it lands. Only an answer older than what is already displayed is dropped.
  const filesRequest = useRef(0);
  const committedFilesRequest = useRef(0);
  // How many listings are still in flight, and a bump each time that reaches
  // zero. The destructive close waits for quiet, not for a particular id: a
  // request that fails never commits, so keying off "newest issued" would
  // block the close for as long as the app ran.
  const pendingFilesRequests = useRef(0);
  // The newest request that FAILED. A failure is not an answer, so it cannot
  // refute anything — but it does mean the tree may have moved in a way no
  // surviving snapshot saw, which taints every older snapshot for the one
  // purpose that cannot be undone. See the close below.
  const failedFilesRequest = useRef(0);
  const [listingsSettled, setListingsSettled] = useState(0);
  const [fileListingCommit, setFileListingCommit] = useState<{
    request: number;
    listingSource: "cached" | "fresh";
  } | null>(null);
  // The newest request someone waits to see answered: the Explorer settles
  // its optimistic rows on it. A listing that changed nothing keeps the last
  // commit, so the memoized Explorer and the shell skip a render, unless a
  // waiter needs this request to be the one shown.
  const awaitedFilesRequest = useRef(0);
  // Resolves with main's answer, also when a newer answer already shows.
  const refreshFiles = useCallback(
    async (options: { allowCached?: true } = {}) => {
      const request = ++filesRequest.current;
      const visibilityGeneration = token.visibilityGeneration;
      pendingFilesRequests.current += 1;
      try {
        const result = await bridge().listWorkspaceFiles({
          workspaceId,
          ...options,
        });
        if (workspaceToken.current !== token || request <= committedFilesRequest.current) {
          return result;
        }
        committedFilesRequest.current = request;
        // IPC returns new arrays even when revalidation found no change.
        // Keep the indexes and explorer tree; freshness still commits below.
        const shown = shownListing.current;
        const nextFolders = result.folders ?? [];
        const sameFiles =
          shown.files.length === result.files.length &&
          shown.files.every((file, index) => {
            const next = result.files[index];
            return file.path === next.path && file.kind === next.kind && file.icon === next.icon;
          });
        const sameFolders =
          shown.folders.length === nextFolders.length &&
          shown.folders.every((folder, index) => folder === nextFolders[index]);
        shownListing.current = {
          files: sameFiles ? shown.files : result.files,
          folders: sameFolders ? shown.folders : nextFolders,
        };
        setFiles(shownListing.current.files);
        setFolders(shownListing.current.folders);
        if (
          visibilityGeneration === token.visibilityGeneration &&
          request > failedFilesRequest.current
        )
          setVisibility((current) => {
            const next = result.visibility;
            return current.token === token &&
              current.verdict.status === next.status &&
              sameVisibilityPolicy(current.verdict.rules, next.rules)
              ? current
              : { token, verdict: { status: next.status, rules: next.rules } };
          });
        setFilesRevalidated(result.cached !== true);
        const listingSource = result.cached === true ? "cached" : "fresh";
        setFileListingCommit((current) =>
          current !== null &&
          sameFiles &&
          sameFolders &&
          current.listingSource === listingSource &&
          awaitedFilesRequest.current <= current.request
            ? current
            : { request, listingSource },
        );
        return result;
      } catch (error) {
        if (workspaceToken.current === token && request > failedFilesRequest.current) {
          failedFilesRequest.current = request;
          if (request > committedFilesRequest.current)
            setVisibility({ token, verdict: unavailableVisibility });
        }
        throw error;
      } finally {
        pendingFilesRequests.current -= 1;
        if (pendingFilesRequests.current === 0) {
          setListingsSettled((settled) => settled + 1);
        }
      }
    },
    [workspaceId, token],
  );

  const hasCommittedListing = useCallback(() => committedFilesRequest.current !== 0, []);
  // The newest listing asked for, answered or not. The caller waits for it to
  // show, so its answer commits even when it changed nothing.
  const newestFilesRequest = useCallback(() => {
    awaitedFilesRequest.current = filesRequest.current;
    return filesRequest.current;
  }, []);
  const prepareRestoredTabPruning = useCallback(
    (restoredTabPaths: ReadonlySet<string>, dirtyPaths: ReadonlySet<string>) => {
      if (!filesRevalidated || restoredTabPaths.size === 0) return null;
      // Closing a tab is destructive, so it waits until no listing is in
      // flight. The watermark above deliberately lets an older success fill the
      // display — right for the explorer, wrong for closing tabs, because a
      // pull still in flight can carry back a file this older listing predates.
      // Once everything has settled, the committed response is the newest
      // SUCCESS by construction (a response only commits if it is newer than
      // what is displayed), so a failed newer request leaves the older listing
      // authoritative instead of blocking the close for the rest of the session.
      if (pendingFilesRequests.current > 0) return null;
      // A failure since the displayed listing was issued means the tree may
      // have changed in a way this snapshot never saw — refreshShareView pulls
      // a file back and the listing that would have shown it is the one that
      // failed. Closing on the older snapshot would then close a tab whose file
      // exists. Waiting costs a delay; closing costs the user their tab, so the
      // close waits for a success issued after the failure. Not a deadlock: the
      // next successful listing re-enables it.
      if (committedFilesRequest.current <= failedFilesRequest.current) return null;
      // A dirty tab is never closed. Closing it unmounts the keyed inspector
      // mid-draft, whose cleanup flushes best-effort to a path that no longer
      // exists; the write fails, the failure is swallowed, and the draft is
      // gone with no error and no way back. Waiting costs nothing: this re-runs
      // when the draft settles, and closes the tab then.
      const closable = new Set([...restoredTabPaths].filter((path) => !dirtyPaths.has(path)));
      const fileExists = (path: string) => presentPaths.has(path);
      return (state: WorkbenchState) => pruneMissingRestoredTabs(state, closable, fileExists);
    },
    [filesRevalidated, presentPaths],
  );

  return {
    files,
    folders,
    visibility,
    invalidateVisibility,
    fileIndex,
    filesRevalidated,
    listingsSettled,
    fileListingCommit,
    refreshFiles,
    hasCommittedListing,
    newestFilesRequest,
    prepareRestoredTabPruning,
  };
}
