import { workspacePathKey } from "./workspacePathKey";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import type { ShareViewFilesTarget } from "./shareViewFiles";
import type { WorkspaceFileListingScope } from "@dohc/workspace-contracts/workspace-paths";

export interface OwnedWorkspaceSearchSource {
  target: ShareViewFilesTarget;
  // Absent only for a standalone shared view, where no ordinary files remain
  // available if its sole owner cannot repair.
  prefix?: string;
}

export interface OwnedWorkspaceReadPortInput {
  listFiles(scope?: WorkspaceFileListingScope): Promise<WorkspacePathListing>;
  lookupFiles(paths: readonly string[]): Promise<WorkspacePathListing>;
  hasShareState: boolean;
  searchSources: readonly OwnedWorkspaceSearchSource[];
  // Resolves with the share-relative paths held back from the folder.
  repairProjection(target: ShareViewFilesTarget): Promise<ReadonlySet<string>>;
  onSearchSourceFailure?: (source: OwnedWorkspaceSearchSource, error: unknown) => void;
}

/** What a search over the owned workspace may read and return. */
export interface OwnedWorkspaceSearchView {
  allowPath(path: string): boolean;
  // null means every path belongs to the local workspace, so callers do not
  // need an owner listing to filter a full-workspace search.
  listing: WorkspacePathListing | null;
}

export interface OwnedWorkspaceLookup {
  listFiles(scope?: WorkspaceFileListingScope): Promise<WorkspacePathListing>;
  lookupFiles(paths: readonly string[]): Promise<WorkspacePathListing>;
}

/** The owned workspace's file listing and search scope: owner bytes for
 * received shares, the disk for everything else. */
export interface OwnedWorkspaceReadPort {
  listFiles(scope?: WorkspaceFileListingScope): Promise<WorkspacePathListing>;
  prepareLookup(): Promise<OwnedWorkspaceLookup>;
  prepareSearch(): Promise<OwnedWorkspaceSearchView>;
}

function matchesFailedPrefix(path: string, failedPrefixes: ReadonlySet<string>): boolean {
  if (failedPrefixes.size === 0) return false;
  const key = workspacePathKey(path);
  if (failedPrefixes.has(key)) return true;
  for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
    if (failedPrefixes.has(key.slice(0, slash))) return true;
  }
  return false;
}

export function createOwnedWorkspaceReadPort(
  input: OwnedWorkspaceReadPortInput,
): OwnedWorkspaceReadPort {
  async function prepareLookup(): Promise<OwnedWorkspaceLookup> {
    const failedPrefixes = new Set<string>();
    // Exact paths: on a disk that ignores case, a held spelling shares its
    // file with another spelling, which stays readable.
    const held = new Set<string>();
    for (const source of input.searchSources) {
      try {
        for (const path of await input.repairProjection(source.target)) {
          held.add(source.prefix === undefined ? path : `${source.prefix}/${path}`);
        }
      } catch (error) {
        if (source.prefix === undefined) throw error;
        failedPrefixes.add(workspacePathKey(source.prefix));
        input.onSearchSourceFailure?.(source, error);
      }
    }
    const allowed = (path: string) => !held.has(path) && !matchesFailedPrefix(path, failedPrefixes);
    const visible = (listed: WorkspacePathListing): WorkspacePathListing => ({
      files: listed.files.filter((file) => allowed(file.path)),
      folders: (listed.folders ?? []).filter(allowed),
    });
    return {
      listFiles: async (scope) => visible(await input.listFiles(scope)),
      lookupFiles: async (paths) => visible(await input.lookupFiles(paths.filter(allowed))),
    };
  }

  return {
    listFiles: input.listFiles,
    prepareLookup,
    async prepareSearch(): Promise<OwnedWorkspaceSearchView> {
      if (!input.hasShareState) {
        return { listing: null, allowPath: () => true };
      }
      const listed = await (await prepareLookup()).listFiles();
      const allowed = new Set(listed.files.map((file) => workspacePathKey(file.path)));
      return {
        listing: listed,
        allowPath: (path) => allowed.has(workspacePathKey(path)),
      };
    },
  };
}
