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
  | "getActiveVersion"
  | "resolveFiles"
  | "resolveWorkReference"
  | "captureSourceMetadata"
  | "hydrateCapturedSources"
  | "listTextFileMetadata"
  | "workspace"
>;

type Resolution = Awaited<ReturnType<DescribeWorkRefAdapter["resolveWorkReference"]>>;

/**
 * The same file or app in the open version, for a reference made in another.
 * A version starts with the ids of the version it was made from. A merge gives
 * a file that is new to Main a new id at the same path, so the path comes second.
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
  const here = results.find((result) => result.status === "found");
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
        // Agent lookups keep to references made in the open version.
        const resolution = agent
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
