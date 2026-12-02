import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { datasetPathOf } from "../workspaces/datasetAddress";
import { workReferenceView } from "../workspaces/workReferenceViews";
import type { DescribeWorkReferencesPayload, WorkReferenceView } from "./bridgeContract";

export type DescribeWorkRefAdapter = Pick<
  VersionedLiveAdapter,
  | "getActiveVersion"
  | "resolveWorkReference"
  | "captureSourceMetadata"
  | "hydrateCapturedSources"
  | "listTextFileMetadata"
  | "workspace"
>;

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
    { workspaceId, references }: DescribeWorkReferencesPayload,
    { operation }: { operation: Operation },
  ): Promise<WorkReferenceView[]> => {
    const views = await deps.withEngineAdapter(operation.workspace, async (adapter) => {
      const activeVersionId = (await adapter.getActiveVersion({ workspaceId }))?.id ?? null;
      return Promise.all(
        references.map(async (reference) => {
          const resolution = await adapter.resolveWorkReference({
            workspaceId,
            reference,
            signal: operation.signal,
          });
          const isData =
            resolution?.status === "found" &&
            resolution.state !== "deleted" &&
            (resolution.target.kind === "transactionalCollection" ||
              resolution.target.kind === "transactionalRecord");
          const datasetPath = isData
            ? await datasetPathOf(
                adapter,
                workspaceId,
                resolution.target.datasetId,
                operation.signal,
              )
            : null;
          return workReferenceView(reference, resolution, datasetPath, activeVersionId);
        }),
      );
    });
    if (views === null) throw new Error("The workspace engine is not running.");
    return views;
  };
}
