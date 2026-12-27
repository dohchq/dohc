import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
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
  | "getMoment"
  | "listMoments"
  | "listVersions"
  | "resolveFiles"
  | "resolveWorkReference"
  | "captureSourceMetadata"
  | "hydrateCapturedSources"
  | "listTextFileMetadata"
  | "workspace"
>;

/**
 * The same file or app in the open version, for a reference made in another.
 * A file keeps its id in every version it reaches, by a fork, a merge or an
 * update. Another file at its old path is different work.
 */
async function inOpenVersion(
  adapter: DescribeWorkRefAdapter,
  workspaceId: string,
  versionId: string | null,
  resolution: WorkReferenceResolution,
  signal: AbortSignal,
): Promise<WorkReferenceResolution> {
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
 * A folder with an app.publish.json is known by that file, so an index.html
 * there is the same app only if it was already there when that file came, or
 * the two came from one folder. When a merge brought both at once, the version
 * the reference was made in knows.
 */
async function isStillThatApp(
  adapter: DescribeWorkRefAdapter,
  workspaceId: string,
  { objectId, ...here }: { objectId: string; versionId: string; path: string },
  made: WorkReferenceResolution,
  signal: AbortSignal,
): Promise<boolean> {
  const name = here.path.split("/").at(-1)!;
  if (name !== "index.html") return name === "app.publish.json";
  const { results } = await adapter.resolveFiles({
    workspaceId,
    versionId: here.versionId,
    targets: [{ path: here.path.slice(0, -name.length) + "app.publish.json" }],
    signal,
  });
  const manifest = results[0];
  if (manifest?.status !== "found") return true;
  const versions = await adapter.listVersions({ workspaceId, includeArchived: true });
  // A file's changes in a version, newest first: its own, then its parent's up to the fork, and so on.
  async function* history(versionId: string, objectId: string, before?: number) {
    let version = versions.find(({ id }) => id === versionId);
    let changed = true;
    while (version) {
      let beforeMomentOrder = before;
      while (changed) {
        const page = await adapter.listMoments({
          workspaceId,
          versionId: version.id,
          objectId,
          limit: 500,
          metadataOnly: true,
          ...(beforeMomentOrder !== undefined ? { beforeMomentOrder } : {}),
        });
        signal.throwIfAborted();
        yield* page.moments.filter((moment) => !moment.syncRecordOnly);
        if (page.nextBeforeMomentOrder === null) break;
        beforeMomentOrder = page.nextBeforeMomentOrder;
      }
      const { versionId: parent, momentId } = version.forkPoint ?? {};
      // Without a moment, the parent had no changes of its own yet, so any it has came later.
      changed = !!momentId;
      if (momentId) {
        const fork = await adapter.getMoment({ workspaceId, momentId });
        if (!fork) return;
        before = Math.min(before ?? Infinity, fork.momentOrder + 1);
      }
      version = versions.find(({ id }) => id === parent);
    }
  }
  // Null when this version first saw the index.html after the other file.
  const sameIn = async (versionId: string, path: string) => {
    const folder = folderOf(path);
    let came: number | undefined;
    let from: string | undefined;
    for await (const moment of history(versionId, manifest.objectId)) {
      const at = folderOf(moment.path);
      if (at === folder) came = moment.momentOrder;
      const was = at === folder && moment.beforePath ? folderOf(moment.beforePath) : at;
      if (was === folder) continue;
      from = was;
      break;
    }
    if (came === undefined) return false;
    for await (const moment of history(versionId, objectId, came))
      return [folder, from].includes(folderOf(moment.path));
    return null;
  };
  const same = await sameIn(here.versionId, here.path);
  if (same !== null) return same;
  return (
    made.status === "found" &&
    made.target.kind === "app" &&
    made.target.versionId !== here.versionId &&
    made.path !== undefined &&
    (await sameIn(made.target.versionId, made.path)) === true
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
          !agent &&
          !shareView &&
          !(await isStillThatApp(
            adapter,
            workspaceId,
            { ...here.target, path: here.path },
            made,
            operation.signal,
          ));
        const resolution: WorkReferenceResolution = moved ? { ...here, state: "deleted" } : here;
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
