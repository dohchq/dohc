import { lstat } from "node:fs/promises";
import { policyShowsInSearch } from "@dohc/security-contract/effective-policy";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { resolveWorkspaceFile } from "../workspaces/workspaceAssets";
import { readWorkspaceEnginePolicy } from "../workspaces/workspaceEnginePolicyFile";

// An owner's canvas can identify files the agent can already discover. Keep
// ordinary message links opaque and never use a label as an address.
export async function canvasFilePaths(
  adapter: Pick<VersionedLiveAdapter, "getActiveVersion" | "resolveWorkReference">,
  { workspaceId, rootPath }: { workspaceId: string; rootPath: string },
  references: string[],
  signal: AbortSignal,
) {
  const paths = new Map<string, string>();
  const policy = await readWorkspaceEnginePolicy(rootPath);
  if (policy.errors.length) return paths;
  const versionId = (await adapter.getActiveVersion({ workspaceId }))?.id;
  if (!versionId) return paths;

  async function find(reference: string) {
    const link = await adapter.resolveWorkReference({ workspaceId, reference, signal });
    if (
      link.status !== "found" ||
      link.reference !== reference ||
      link.state !== "live" ||
      link.target.kind !== "file" ||
      link.target.versionId !== versionId ||
      !link.path
    )
      return;
    const { path } = link;
    const kind = fileKindForPath(path).displayKind;
    if (
      (kind !== "markdown" && kind !== "image") ||
      isSharedWithMePath(path) ||
      classifyEngineFilePathForRead(path, process.platform).kind !== "tracked" ||
      !policyShowsInSearch({
        path,
        filesPolicy: policy.filesPolicy,
        visibilityPolicy: policy.visibilityPolicy,
        ignoresCase: policy.ignoresCase === true,
      })
    )
      return;
    const file = await resolveWorkspaceFile(rootPath, path, "read");
    if (file.resolvedPath === path && (await lstat(file.realTarget)).isFile())
      paths.set(reference, path);
  }

  // Match the work-link batch size. A missing file or stale reference must
  // not hide the rest of the canvas.
  for (let i = 0; i < references.length; i += 64) {
    signal.throwIfAborted();
    await Promise.allSettled(references.slice(i, i + 64).map(find));
  }
  if ((await adapter.getActiveVersion({ workspaceId }))?.id !== versionId) paths.clear();
  return paths;
}
