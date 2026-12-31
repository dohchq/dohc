import type {
  ShareViewFileReadOutcome,
  ShareViewFiles,
  ShareViewFilesTarget,
} from "./shareViewFiles";
import {
  shareMountRegistryIsPresent,
  storedShareMounts,
  type ShareViewFilesWorkspaceRecord,
} from "./shareViewFilesTarget";
import { shareViewIsPresent } from "./shareViewMarker";
import { prepareShareProjectionRead, resolveShareMountPath } from "./shareMounts";
import {
  assertWorkspaceAssetIdentity,
  type WorkspaceAssetHead,
  type PreparedWorkspaceFileRead,
  type WorkspaceTextReadResult,
} from "./workspaceAssets";
import { defaultDatabaseReader } from "./workspaceDatabase";
import type { DatabasePageView, DatabaseSnapshotView } from "./workspaceDatabaseTypes";

export interface OwnedWorkspaceDatabaseReader {
  readPrepared(path: string, source: PreparedWorkspaceFileRead): Promise<DatabaseSnapshotView>;
  readBytes(path: string, bytes: Uint8Array): Promise<DatabaseSnapshotView>;
  readPagePrepared(
    path: string,
    source: PreparedWorkspaceFileRead,
    table: string,
    offset: number,
  ): Promise<DatabasePageView>;
  readPageBytes(
    path: string,
    bytes: Uint8Array,
    table: string,
    offset: number,
  ): Promise<DatabasePageView>;
}

export interface OwnedWorkspaceFileReader {
  readText(path: string): Promise<WorkspaceTextReadResult>;
  readAsset(
    path: string,
    expectedObjectId?: string,
    restrictTo?: "exact-local",
  ): Promise<{ path: string } & Extract<ShareViewFileReadOutcome, { kind: "asset" }>>;
  readDatabase(path: string): Promise<DatabaseSnapshotView>;
  readDatabasePage(path: string, table: string, offset: number): Promise<DatabasePageView>;
}

export async function resolveOwnedWorkspaceSharePath(
  workspace: ShareViewFilesWorkspaceRecord,
  path: string,
): Promise<{
  target: ShareViewFilesTarget;
  path: string;
} | null> {
  if (shareViewIsPresent(workspace.shareView)) {
    return {
      target: {
        kind: "standalone",
        workspaceId: workspace.workspaceId,
      },
      path,
    };
  }
  const resolved = await resolveShareMountPath(
    workspace.rootPath,
    path,
    storedShareMounts(workspace),
    shareMountRegistryIsPresent(workspace),
  );
  return resolved === null
    ? null
    : {
        target: {
          kind: "mount",
          workspaceId: workspace.workspaceId,
          shareId: resolved.mount.shareId,
        },
        path: resolved.path,
      };
}

/** Reads local files from disk and received-share files from their owner store. */
export function createOwnedWorkspaceFileReader(input: {
  workspace: ShareViewFilesWorkspaceRecord;
  files: Pick<ShareViewFiles, "read">;
  readLocalAssetHead?(path: string): Promise<WorkspaceAssetHead | null>;
  databaseReader?: OwnedWorkspaceDatabaseReader;
}): OwnedWorkspaceFileReader {
  type PreparedRead =
    | { kind: "local"; source: PreparedWorkspaceFileRead }
    | { kind: "share"; target: ShareViewFilesTarget; path: string };

  async function prepareRead(path: string): Promise<PreparedRead> {
    if (shareViewIsPresent(input.workspace.shareView)) {
      return {
        kind: "share",
        target: {
          kind: "standalone",
          workspaceId: input.workspace.workspaceId,
        },
        path,
      };
    }
    const prepared = await prepareShareProjectionRead(
      input.workspace.rootPath,
      path,
      storedShareMounts(input.workspace),
      shareMountRegistryIsPresent(input.workspace),
    );
    return prepared.kind === "local"
      ? prepared
      : {
          kind: "share",
          target: {
            kind: "mount",
            workspaceId: input.workspace.workspaceId,
            shareId: prepared.mount.shareId,
          },
          path: prepared.path,
        };
  }

  async function readAsset(
    path: string,
    expectedObjectId?: string,
    restrictTo?: "exact-local",
  ): Promise<{
    path: string;
    kind: "asset";
    bytes: Buffer;
    mediaType: string;
  }> {
    const prepared = await prepareRead(path);
    // A picture selected for export must be the visible local path we checked.
    // Decide on the same prepared read so a link cannot redirect it afterwards.
    if (
      restrictTo === "exact-local" &&
      (prepared.kind !== "local" || prepared.source.path !== path)
    )
      throw new Error("Choose the original picture in this home, outside any received share.");
    if (prepared.kind === "local") {
      const source = await prepared.source.readAsset();
      if (expectedObjectId !== undefined) {
        const head = await input.readLocalAssetHead?.(source.path);
        assertWorkspaceAssetIdentity(source.path, expectedObjectId, head, source.bytes);
      }
      return {
        path: source.path,
        kind: "asset",
        bytes: source.bytes,
        mediaType: source.mediaType,
      };
    }
    return { path: prepared.path, ...(await readShareAsset(prepared, expectedObjectId)) };
  }

  async function readShareAsset(
    prepared: Extract<PreparedRead, { kind: "share" }>,
    expectedObjectId?: string,
  ) {
    const read = await input.files.read(prepared.target, {
      kind: "asset",
      path: prepared.path,
      expectedObjectId,
    });
    if (read.kind !== "asset") {
      throw new Error("Shared asset read returned an invalid result.");
    }
    return read;
  }

  const databaseReader = input.databaseReader ?? defaultDatabaseReader;

  return {
    async readText(path) {
      const prepared = await prepareRead(path);
      if (prepared.kind === "local") {
        return prepared.source.readText();
      }
      const read = await input.files.read(prepared.target, {
        kind: "text",
        path: prepared.path,
      });
      if (read.kind !== "text") {
        throw new Error("Shared text read returned an invalid result.");
      }
      return read;
    },

    readAsset,

    async readDatabase(path) {
      const prepared = await prepareRead(path);
      if (prepared.kind === "local") {
        return databaseReader.readPrepared(path, prepared.source);
      }
      return databaseReader.readBytes(path, (await readShareAsset(prepared)).bytes);
    },

    async readDatabasePage(path, table, offset) {
      const prepared = await prepareRead(path);
      if (prepared.kind === "local") {
        return databaseReader.readPagePrepared(path, prepared.source, table, offset);
      }
      return databaseReader.readPageBytes(
        path,
        (await readShareAsset(prepared)).bytes,
        table,
        offset,
      );
    },
  };
}
