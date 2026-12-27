import type { OwnerAppPublicationRequest } from "@dohc/cli/app-publication";
import {
  parseAppDatasetCapability,
  resolveAppDatasetReferenceBinding,
} from "@dohc/security-contract/dataset";
import { parseDatasetBinding } from "@dohc/security-contract/dataset-authorization";
import { isShareablePath, visibleSharePath } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { verifyLocalAppFrontend, type VerifyLocalAppFrontendDeps } from "./appFrontendVerifier";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "./closedAppCompiler";
import { CollectionRulesNotSharedError } from "./ownerAppPublication";
import { memberDatasetCapability, readCollectionRules } from "./personalApps";
import { recordedShareSelector } from "./shareViewRecords";
import { shareViewWriteLevel, shareViewWriteScopeOf } from "./shareWriteGate";

const PERSONAL_HINT = 'To verify a Personal app, add "personal": true.';

/** Verifies a received share's app offline, at the share's level, on empty Collections built from its rules files. */
export function createSharedAppVerifier<
  Workspace extends { workspaceId: string; shareView?: unknown; rootPath?: string },
>(deps: {
  withAdapter<T>(
    workspace: Workspace,
    work: (adapter: VersionedLiveAdapter) => Promise<T>,
  ): Promise<T | null>;
  compile(request: ClosedAppBuildRequest, signal: AbortSignal): Promise<ClosedAppBuild>;
  verify(): Pick<VerifyLocalAppFrontendDeps, "compileDataset" | "datasetRuntime" | "runBrowser">;
  settle?(workspace: Workspace): Promise<{ deferredWrites: readonly string[] }>;
}) {
  const byAppRoot = async (): Promise<never> => {
    throw new Error("Verify a shared app by appRoot.");
  };
  return async (
    input: Extract<OwnerAppPublicationRequest, { action: "verifyFrontend" }>,
    operation: { workspace: Workspace; signal: AbortSignal; assertCurrent(): void },
  ) => {
    const { workspace, signal } = operation;
    if (input.publicationId !== undefined) return byAppRoot();
    const selector = recordedShareSelector(
      (workspace.shareView as { grantedSelector?: unknown } | null)?.grantedSelector,
    );
    // A joined workspace verifies its Personal apps instead.
    if (!selector || selector.wholeWorkspace)
      throw new Error(
        selector ? PERSONAL_HINT : "Only the original workspace can publish this app.",
      );
    const versionId = selector.versionId ?? "main";
    if (input.versionId !== undefined && input.versionId !== versionId)
      throw new Error(`This share holds version ${versionId}. Verify that version.`);
    const sharedPath = (path: string) =>
      isShareablePath(path) &&
      !isSharedWithMePath(path) &&
      visibleSharePath(selector, path) === path;
    if (!sharedPath(`${input.appRoot}/app.publish.json`))
      throw new Error(`${input.appRoot} isn't in this share. ${PERSONAL_HINT}`);
    // The share's own write gate gives no level once it ended or its marker is damaged.
    const scope = shareViewWriteScopeOf(workspace.shareView, null)!;
    const access = shareViewWriteLevel(scope, "somewhere") ?? "view";
    const rules = new Map<string, Awaited<ReturnType<typeof readCollectionRules>>>();
    return verifyLocalAppFrontend(
      { ...input, versionId },
      {
        workspaceId: workspace.workspaceId,
        workspaceRoot: workspace.rootPath ?? [],
        signal,
        assertCurrent: () => operation.assertCurrent(),
        flushCapture: () =>
          access === "edit" && deps.settle
            ? deps.settle(workspace)
            : Promise.resolve({ deferredWrites: [] }),
        withAdapter: (work) => deps.withAdapter(workspace, work),
        compile: deps.compile,
        ...deps.verify(),
        sharedPath,
        // As a received share creates records: Edit on a grant that covers the folder.
        sharedCreates: (folder) =>
          access === "edit" &&
          (selector.collectionFolders?.includes(folder) === true ||
            (sharedPath(folder) &&
              selector.paths.some((root) => folder === root || folder.startsWith(`${root}/`)))),
        async sharedDatasetId(reference, adapter) {
          if (reference.datasetPath === undefined) throw new CollectionRulesNotSharedError();
          const read = await readCollectionRules(adapter, {
            workspaceId: workspace.workspaceId,
            versionId: "main",
            datasetPath: reference.datasetPath,
            revision: reference.revision ?? 1,
            revisionSha256: reference.revisionSha256,
            signal,
            readable: sharedPath,
            missing: () => new CollectionRulesNotSharedError(),
          });
          operation.assertCurrent();
          rules.set(read.revision.datasetId, read);
          return read.revision.datasetId;
        },
        async resolveDatasetCapability(reference, datasetId, alias) {
          const read = rules.get(datasetId)!;
          // Owner-only actions are never available, and changes need Edit. The app keeps its
          // createFields and fieldNames. Its linkReads give no recipient authority.
          const capability = memberDatasetCapability(
            {
              ...reference,
              createFields: undefined,
              linkReads: undefined,
              fieldNames: undefined,
            },
            datasetId,
            { ...read.revision.definition, ...read.revision, tables: [] },
            // A pinned share's preview refuses each change when it runs instead.
            access === "edit" || versionId !== "main",
            alias,
          );
          const { createFields } = parseDatasetBinding(
            resolveAppDatasetReferenceBinding(
              { ...reference, linkReads: undefined },
              datasetId,
              read.revision,
            ),
            read.revision,
          );
          return parseAppDatasetCapability({
            ...capability,
            ...(createFields ? { createFields } : {}),
            ...(reference.fieldNames ? { fieldNames: true } : {}),
          });
        },
        datasetCaller: () => ({ access, helper: true }),
        approvedArtifacts: async (datasetId) => ({ ...rules.get(datasetId)!, active: true }),
        verificationPublication: byAppRoot,
      },
    );
  };
}
