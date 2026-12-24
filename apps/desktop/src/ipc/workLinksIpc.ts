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
  | "listMoments"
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
 * A file keeps its id in every version it reaches, by a fork, a merge or an
 * update. Another file at its old path is different work.
 */
async function inOpenVersion(
  adapter: DescribeWorkRefAdapter,
  workspaceId: string,
  versionId: string | null,
  resolution: Resolution,
  signal: AbortSignal,
): Promise<Resolution> {
  if (versionId === null || resolution.status !== "found") return resolution;
  const { target } = resolution;
  if ((target.kind !== "file" && target.kind !== "app") || target.versionId === versionId)
    return resolution;
  const { results } = await adapter.resolveFiles({
    workspaceId,
    versionId,
    targets: [{ objectId: target.objectId }],
    signal,
  });
  const here = results[0];
  return here?.status === "found"
    ? { ...resolution, state: "live", path: here.path, target: { ...target, versionId } }
    : resolution;
}

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/**
 * Whether the file an app is known by is still what makes its folder that app.
 * An index.html stops being it when it moves into a folder that is an app
 * already. An app that gains its app.publish.json later stays the same app.
 */
async function isStillThatApp(
  adapter: DescribeWorkRefAdapter,
  workspaceId: string,
  versionId: string,
  { objectId, path }: { objectId: string; path: string },
  signal: AbortSignal,
): Promise<boolean> {
  const folder = folderOf(path);
  const inFolder = (name: string) => (folder ? `${folder}/${name}` : name);
  if (path === inFolder("app.publish.json")) return true;
  if (path !== inFolder("index.html")) return false;
  const { results } = await adapter.resolveFiles({
    workspaceId,
    versionId,
    targets: [{ path: inFolder("app.publish.json") }],
    signal,
  });
  const manifest = results[0];
  if (manifest?.status !== "found") return true;
  const newest = async (id: string, before?: number) => {
    const { moments } = await adapter.listMoments({
      workspaceId,
      objectId: id,
      limit: before === undefined ? 200 : 1,
      metadataOnly: true,
      ...(before !== undefined ? { beforeMomentOrder: before } : {}),
    });
    signal.throwIfAborted();
    return moments;
  };
  const arrived = (await newest(objectId)).find(
    (moment) =>
      moment.operation === "rename" &&
      folderOf(moment.path) === folder &&
      moment.beforePath &&
      folderOf(moment.beforePath) !== folder,
  );
  if (!arrived) return true;
  // The folder itself moved, and its app.publish.json came along, or that file was made later.
  const from = folderOf(arrived.beforePath!);
  const [then] = await newest(manifest.objectId, arrived.momentOrder);
  return (
    !then ||
    folderOf(then.path) === from ||
    (!!then.beforePath && folderOf(then.beforePath) === from)
  );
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
        const here =
          agent || shareView
            ? made
            : await inOpenVersion(adapter, workspaceId, activeVersionId, made, operation.signal);
        const moved =
          here.status === "found" &&
          here.target.kind === "app" &&
          here.path !== undefined &&
          here.target.versionId === activeVersionId &&
          !shareView &&
          !(await isStillThatApp(
            adapter,
            workspaceId,
            activeVersionId,
            { objectId: here.target.objectId, path: here.path },
            operation.signal,
          ));
        const resolution: Resolution = moved ? { ...here, state: "deleted" } : here;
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
