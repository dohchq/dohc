import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { datasetPathOf } from "../workspaces/datasetAddress";
import { workReferenceView } from "../workspaces/workReferenceViews";
import type { LinksWorkInput, LinksWorkResult } from "@dohc/workspace-contracts/links";
import {
  isSharedWithMePath,
  validateUserReadPath,
} from "@dohc/workspace-contracts/workspace-paths";

export type DescribeWorkRefAdapter = Pick<
  VersionedLiveAdapter,
  | "compareTextFileVersions"
  | "getActiveVersion"
  | "listMoments"
  | "resolveFiles"
  | "resolveWorkReference"
  | "captureSourceMetadata"
  | "hydrateCapturedSources"
  | "listTextFileMetadata"
  | "workspace"
>;

type Resolution = Awaited<ReturnType<DescribeWorkRefAdapter["resolveWorkReference"]>>;

type VersionFile = { versionId: string; objectId: string };

/** Whether a merge or an update between two versions wrote one of these files at `path` as a copy of the other. */
async function copiedByMerge(
  adapter: DescribeWorkRefAdapter,
  workspaceId: string,
  path: string,
  one: VersionFile,
  other: VersionFile,
  signal: AbortSignal,
): Promise<boolean> {
  // What the last merge at this path copied, or the file both versions started from.
  const { base } = await adapter.compareTextFileVersions({
    workspaceId,
    sourceVersionId: one.versionId,
    targetVersionId: other.versionId,
    path,
  });
  signal.throwIfAborted();
  const copy =
    base?.objectId === one.objectId ? other : base?.objectId === other.objectId ? one : null;
  if (!copy) return false;
  // The other file is that copy only if the merge is how it began here.
  let beforeMomentOrder: number | undefined;
  for (;;) {
    const page = await adapter.listMoments({
      workspaceId,
      ...copy,
      limit: 500,
      metadataOnly: true,
      ...(beforeMomentOrder !== undefined ? { beforeMomentOrder } : {}),
    });
    signal.throwIfAborted();
    if (page.nextBeforeMomentOrder === null) {
      const began = page.moments.at(-1);
      return (
        began !== undefined &&
        !began.beforePresent &&
        began.path === path &&
        /^version-(?:merge|update)-/.test(began.metadataCorrelationId ?? "")
      );
    }
    beforeMomentOrder = page.nextBeforeMomentOrder;
  }
}

/**
 * The same file or app in the open version, for a reference made in another.
 * A version starts with the ids of the version it was made from. A merge gives
 * a file that is new to the other version its own id at the same path. Any
 * other file at that path is different work.
 */
async function inOpenVersion(
  adapter: DescribeWorkRefAdapter,
  workspaceId: string,
  versionId: string | null,
  resolution: Resolution,
  signal: AbortSignal,
): Promise<Resolution> {
  if (versionId === null || resolution.status !== "found") return resolution;
  const { target, path } = resolution;
  if ((target.kind !== "file" && target.kind !== "app") || target.versionId === versionId)
    return resolution;
  const { results } = await adapter.resolveFiles({
    workspaceId,
    versionId,
    targets: [{ objectId: target.objectId }, ...(path === undefined ? [] : [{ path }])],
    signal,
  });
  const [byId, byPath] = results;
  let here = byId?.status === "found" ? byId : null;
  if (!here && path !== undefined && byPath?.status === "found") {
    const found = { versionId, objectId: byPath.objectId };
    if (await copiedByMerge(adapter, workspaceId, path, target, found, signal)) here = byPath;
  }
  return here
    ? {
        ...resolution,
        state: "live",
        path: here.path,
        target: { ...target, versionId, objectId: here.objectId },
      }
    : resolution;
}

export function createDescribeWorkReferencesHandler<
  Workspace,
  Operation extends { workspace: Workspace; signal: AbortSignal },
>(deps: {
  withEngineAdapter<T>(
    workspace: Workspace,
    work: (adapter: DescribeWorkRefAdapter) => Promise<T>,
  ): Promise<T | null>;
}) {
  return async (
    { workspaceId, references }: LinksWorkInput & { workspaceId: string },
    {
      operation,
      agent = false,
      shareView = false,
    }: { operation: Operation; agent?: boolean | "placement"; shareView?: boolean },
  ): Promise<LinksWorkResult> => {
    const views = await deps.withEngineAdapter(operation.workspace, async (adapter) => {
      const activeVersionId = (await adapter.getActiveVersion({ workspaceId }))?.id ?? null;
      if (agent && !activeVersionId)
        return references.map((reference) => workReferenceView(reference, null));
      // A reference that fails to resolve shows as unavailable on its own,
      // so one broken source doesn't hide every widget. When all fail, as
      // when the engine stops, the lookup fails and callers keep what they had.
      const settled = await Promise.allSettled(references.map(describe));
      const failed = settled.find((result) => result.status === "rejected");
      if (failed && (operation.signal.aborted || settled.every((r) => r.status === "rejected")))
        throw failed.reason;
      const found = settled.map((result, i) =>
        result.status === "fulfilled" ? result.value : workReferenceView(references[i]!, null),
      );
      async function describe(reference: string) {
        const made = await adapter.resolveWorkReference({
          workspaceId,
          reference,
          signal: operation.signal,
        });
        // Agent lookups keep to references made in the open version, and so does a
        // received share, which agents read through here too.
        const resolution =
          agent || shareView
            ? made
            : await inOpenVersion(adapter, workspaceId, activeVersionId, made, operation.signal);
        // A received share opens a list by its id, so it never looks for a dataset.json.
        const isData =
          resolution?.status === "found" &&
          resolution.state !== "deleted" &&
          ((resolution.target.kind === "transactionalCollection" && !shareView) ||
            resolution.target.kind === "transactionalRecord");
        const datasetPath = isData
          ? await datasetPathOf(adapter, workspaceId, resolution.target.datasetId, operation.signal)
          : null;
        const view = workReferenceView(
          reference,
          resolution,
          datasetPath,
          activeVersionId,
          shareView,
        );
        if (!agent) return view;
        // Only placement can use a page address. Agent link lookups must
        // never reveal file paths or private conversations from a message.
        const pagePath =
          agent === "placement" &&
          view.kind === "file" &&
          view.open?.to === "file" &&
          fileKindForPath(view.open.path).displayKind === "markdown" &&
          classifyEngineFilePathForRead(view.open.path, process.platform).kind === "tracked"
            ? view.open.path
            : null;
        const path =
          view.open?.to === "data"
            ? view.open.datasetPath
            : view.open?.to === "app"
              ? view.open.path
              : pagePath;
        return path &&
          !isSharedWithMePath(path) &&
          validateUserReadPath(path, { platform: process.platform }).ok
          ? view
          : workReferenceView(reference, null);
      }
      if (agent && (await adapter.getActiveVersion({ workspaceId }))?.id !== activeVersionId)
        throw new Error("The workspace version changed. Read the links again.");
      return found;
    });
    if (views === null) throw new Error("The workspace engine is not running.");
    return { links: views };
  };
}
