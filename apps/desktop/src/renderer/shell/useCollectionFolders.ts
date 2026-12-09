import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import type { AddressedDatasetDescription as DatasetDescription } from "@dohc/cli/dataset";
import { collectionsRefusalError, type CollectionsRefusalRead } from "../../ipc/errorWords";

// Stable empty set: the Explorer is memoized, so the "no collections"
// default must not be a fresh identity per render.
const EMPTY_COLLECTION_FOLDERS: ReadonlySet<string> = new Set();
const EMPTY_DATASETS: DatasetDescription[] = [];

export function useCollectionFolders(
  workspaceId: string,
  workspaceIsReady: boolean,
  isShareView: boolean,
  // Healthy received shares read Collections within their pinned grant.
  shareViewReadsCollections = false,
  shareViewEnded = false,
  // A read of the Collections list worked.
  onListed?: () => void,
) {
  const listed = useRef(onListed);
  listed.current = onListed;
  // Collection folders: the engine's collections.list result,
  // cached as the set of folder paths so the Explorer can route a click on a
  // collection folder to its views. Only the latest issued request commits;
  // a failure quietly keeps the last known set — the engine
  // may simply not be running, and every activity batch retries.
  const [collectionFolders, setCollectionFolders] =
    useState<ReadonlySet<string>>(EMPTY_COLLECTION_FOLDERS);
  // Folders whose dataset.json names no Collection on this computer, which Home shows.
  const [unclaimedDatasetFolders, setUnclaimedDatasetFolders] =
    useState<ReadonlySet<string>>(EMPTY_COLLECTION_FOLDERS);
  const collectionsRequest = useRef(0);
  // `unknown`: the list was cleared for another read, such as the archived
  // list, and no read has landed since. It is being read, or that read failed.
  const [dataState, setDataState] = useState<{
    workspaceId: string;
    datasets: DatasetDescription[];
    nextCursor: string | null;
    unknown?: "reading" | "failed";
  } | null>(null);
  const datasets =
    !shareViewEnded && dataState?.workspaceId === workspaceId ? dataState.datasets : EMPTY_DATASETS;
  const nextDataset =
    !shareViewEnded && dataState?.workspaceId === workspaceId ? dataState.nextCursor : null;
  // The list has loaded at least once. Showing the archived list again keeps it loaded.
  const collectionsListed = !shareViewEnded && dataState?.workspaceId === workspaceId;
  const collectionsUnknown = collectionsListed ? dataState?.unknown : undefined;
  // Why this computer cannot list the workspace's Collections, such as
  // another computer keeping them. The list says so in place, so a refresh
  // after each change does not report it again.
  const [refusalState, setRefusalState] = useState<{
    workspaceId: string;
    refusal: CollectionsRefusalRead;
  } | null>(null);
  const collectionsRefusal =
    refusalState?.workspaceId === workspaceId ? refusalState.refusal : null;
  const datasetRequest = useRef(0);
  const [archiveView, setArchiveView] = useState<{ workspaceId: string; enabled: boolean }>({
    workspaceId,
    enabled: false,
  });
  const includeArchived =
    !isShareView && archiveView.workspaceId === workspaceId && archiveView.enabled;
  const setIncludeArchived = useCallback(
    (enabled: boolean) => {
      datasetRequest.current++;
      setDataState({
        workspaceId,
        datasets: [],
        nextCursor: null,
        unknown: "reading",
      });
      setArchiveView({ workspaceId, enabled });
    },
    [workspaceId],
  );
  const refreshDatasets = useCallback(async () => {
    const request = ++datasetRequest.current;
    // A list that isn't known shows Try again when its read fails, and holds
    // its place again while Try again reads it.
    setDataState((current) =>
      current?.workspaceId === workspaceId && current.unknown === "failed"
        ? { ...current, unknown: "reading" }
        : current,
    );
    // A read a newer one replaced fails without a word, as it answers without one.
    const failed = (error: unknown) => {
      if (request !== datasetRequest.current) return null;
      setDataState((current) =>
        current?.workspaceId === workspaceId && current.unknown
          ? { ...current, unknown: "failed" }
          : current,
      );
      throw error;
    };
    const result = await bridge()
      .dataset({
        workspaceId,
        action: "list",
        limit: 50,
        ...(includeArchived ? { includeArchived: true } : {}),
      })
      .catch(failed);
    if (!result) return;
    const latest = request === datasetRequest.current;
    if (result.kind === "collections-refused") {
      if (latest) {
        setDataState({ workspaceId, datasets: [], nextCursor: null });
        setRefusalState({ workspaceId, refusal: result.refusal });
      }
      return;
    }
    if (!latest) return;
    if (result.kind !== "list") {
      failed(Error("dohc could not read the Collections list."));
      return;
    }
    // An unchanged list keeps the shown state, so the Explorer and the tab
    // labels built from it keep their identity.
    setDataState((current) =>
      current?.workspaceId === workspaceId &&
      current.unknown === undefined &&
      current.nextCursor === result.nextCursor &&
      JSON.stringify(current.datasets) === JSON.stringify(result.datasets)
        ? current
        : { workspaceId, datasets: result.datasets, nextCursor: result.nextCursor },
    );
    setRefusalState(null);
    listed.current?.();
  }, [workspaceId, includeArchived]);
  const loadMoreDatasets = useCallback(async () => {
    if (!nextDataset) return;
    const request = ++datasetRequest.current;
    const result = await bridge().dataset({
      workspaceId,
      action: "list",
      limit: 50,
      after: nextDataset,
      ...(includeArchived ? { includeArchived: true } : {}),
    });
    // A later page that this computer can't list is reported, not shown in place.
    if (result.kind === "collections-refused") throw collectionsRefusalError(result.refusal);
    if (request !== datasetRequest.current) return;
    if (result.kind !== "list") throw Error("dohc could not read the Collections list.");
    setDataState((current) => ({
      workspaceId,
      datasets: [
        ...(current?.workspaceId === workspaceId ? current.datasets : []),
        ...result.datasets,
      ],
      nextCursor: result.nextCursor,
    }));
  }, [workspaceId, nextDataset, includeArchived]);
  const refreshCollections = useCallback(async () => {
    const request = ++collectionsRequest.current;
    try {
      const result = await bridge().listCollections({ workspaceId });
      if (request !== collectionsRequest.current) return;
      // Each activity refresh answers with new sets. Keep the shown one when
      // it names the same folders, so the Explorer does not render again.
      const folders = new Set(result.collections.map((collection) => collection.path));
      setCollectionFolders((current) => (sameFolders(current, folders) ? current : folders));
      const unclaimed = new Set(result.unclaimedDatasetFolders);
      setUnclaimedDatasetFolders((current) =>
        sameFolders(current, unclaimed)
          ? current
          : unclaimed.size
            ? unclaimed
            : EMPTY_COLLECTION_FOLDERS,
      );
    } catch {
      // Collections are an engine capability; without it the explorer keeps
      // plain folder behavior. Nothing to repaint, nothing to report.
    }
  }, [workspaceId]);
  /** Marks a folder just made a Collection, so the Explorer never shows it as a plain folder. A read in flight from before is dropped. */
  const adoptCollectionFolder = useCallback((path: string) => {
    collectionsRequest.current++;
    setCollectionFolders((current) => new Set(current).add(path));
  }, []);
  useEffect(() => {
    return () => {
      collectionsRequest.current++;
      datasetRequest.current++;
    };
  }, [workspaceId]);
  useEffect(() => {
    datasetRequest.current++;
    if (shareViewEnded) setDataState(null);
  }, [shareViewEnded]);
  useEffect(() => {
    if (!workspaceIsReady || (isShareView && !shareViewReadsCollections)) return;
    // First load; afterwards the list rides the files+history activity
    // coalescer below. listCollections is one cheap index read, so no path
    // filter: a new collection appears through collection.yaml writes, a
    // rename or delete arrives as ordinary path activity, and a scope-free
    // event (no paths) must refresh too.
    void refreshCollections();
  }, [workspaceIsReady, isShareView, shareViewReadsCollections, refreshCollections]);

  return {
    collectionFolders,
    unclaimedDatasetFolders,
    refreshCollections,
    adoptCollectionFolder,
    datasets,
    refreshDatasets,
    nextDataset,
    loadMoreDatasets,
    includeArchived,
    setIncludeArchived,
    collectionsRefusal,
    collectionsListed,
    collectionsUnknown,
  };
}

function sameFolders(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const folder of right) if (!left.has(folder)) return false;
  return true;
}
