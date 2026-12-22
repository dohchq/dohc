import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { createDatasetHandler } from "../ipc/datasetIpc";
import type { LocalDatasetHost } from "../workspaces/localDatasetHost";

/**
 * Prepares and approves a file-based Collection change through the handler the
 * window and CLI call. One caller, in Main, with no lock or session to change.
 */
export function collectionReview(
  host: LocalDatasetHost,
  options: {
    adapter: VersionedLiveAdapter;
    datasetPath: string;
    migrationPath: string;
    workspaceId?: string;
  },
) {
  const { adapter, datasetPath, migrationPath, workspaceId = "w" } = options;
  const { signal } = new AbortController();
  const handler = createDatasetHandler({
    withWorkspaceOperation: (_caller: string, _workspaceId, work) =>
      work({ workspace: { workspaceId }, signal, assertCurrent() {} }),
    hostForWorkspace: async () => host,
    flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
    withAdapter: (_workspace, work) => work(adapter),
    createSources: async () => {
      throw new Error("This change writes no source files.");
    },
  });
  type Review = Awaited<ReturnType<typeof prepare>>;
  async function prepare() {
    const result = await handler("owner", {
      action: "prepareMigration",
      workspaceId,
      datasetPath,
      migrationPath,
    });
    if (result.kind !== "migration-prepared") throw new Error("Expected a review");
    return result;
  }
  /** What a person confirms, taken from the review as it was shown. */
  const approval = (review: Review) => ({
    preparationId: review.preparationId,
    revisionSha256: review.revision.revisionSha256,
    approvalDigest: review.approvalDigest,
  });
  return {
    prepare,
    approval,
    async approve(exact: ReturnType<typeof approval>) {
      const result = await handler("owner", { action: "approveMigration", workspaceId, ...exact });
      if (result.kind !== "migrated") throw new Error("Expected a change");
      return result;
    },
    discard: (review: Review) =>
      handler("owner", {
        action: "discardMigration",
        workspaceId,
        preparationId: review.preparationId,
      }),
  };
}
