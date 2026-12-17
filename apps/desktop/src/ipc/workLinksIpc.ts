import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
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
    { workspaceId, references }: LinksWorkInput & { workspaceId: string },
    { operation, agent = false }: { operation: Operation; agent?: boolean },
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
          ? await datasetPathOf(adapter, workspaceId, resolution.target.datasetId, operation.signal)
          : null;
        const view = workReferenceView(reference, resolution, datasetPath, activeVersionId);
        if (!agent) return view;
        // A message can include a private conversation link. This lookup only
        // gives agents addresses for apps and Data Collections the owner holds.
        const path =
          view.open?.to === "data"
            ? view.open.datasetPath
            : view.open?.to === "app"
              ? view.open.path
              : null;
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
