import {
  databaseFolderName,
  databaseOpLogPath,
  DOHC_DATABASES_GUARD,
  notARealFolderRefusal,
  mediaTypeForPath,
} from "@dohc/workspace-core";
import type { ChangeAuthor } from "@dohc/workspace-contracts/engine";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  prepareWorkspaceFileRead,
  resolveWorkspaceFile,
  writeContainedFile,
} from "./workspaceAssets";
import {
  localStateFolder,
  ownedSqliteFiles,
  readOwnedLocalState,
  type LocalStateWorkspace,
} from "./workspaceLocalState";
import type { OwnedWorkspaceDatabaseReader } from "./ownedWorkspaceFileReader";
import type { DatabaseEdit } from "./workspaceDatabaseTypes";
import {
  createWorkspaceDatabaseWorkerOwner,
  type WorkspaceDatabaseWorkerOwner,
} from "./workspaceDatabaseWorker";
import { resolveWorkspaceMetadataDir } from "./workspaceMetadata";
import { UNCOUNTABLE_LOG_VERSION } from "./workspaceDatabaseProtocol";

export type { DatabaseEdit } from "./workspaceDatabaseTypes";

export const workspaceDatabaseWorker = createWorkspaceDatabaseWorkerOwner();

export const defaultDatabaseReader =
  createWorkspaceDatabaseAccess(workspaceDatabaseWorker).workerDatabaseReader();

const OPERATION_COUNTER = "state.sqlite";

async function prepareDatabaseFolder(directory: string, path: string) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stats = await lstat(directory, { bigint: true });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(notARealFolderRefusal({ ...DOHC_DATABASES_GUARD, path }, stats));
  }
  return stats;
}

async function prepareDatabaseStorage(rootPath: string, databasePath: string) {
  const metadata = await resolveWorkspaceMetadataDir(rootPath);
  const slug = databaseFolderName(databasePath);
  const databases = join(metadata, "databases");
  // Check each folder before creating anything beneath it.
  await prepareDatabaseFolder(databases, ".dohc/databases");
  const directory = join(databases, slug);
  const { dev, ino } = await prepareDatabaseFolder(directory, `.dohc/databases/${slug}`);
  return { logPath: join(directory, "operations.jsonl"), storageIdentity: { dev, ino } };
}

// Imports a delimited/structured source file (CSV, JSON, JSONL, Markdown table)
// into a visible SQLite database, reusing the sqlite-worker engine's parser and
// schema inference. The materialized bytes are written atomically (a safe
// materialization point) so the watcher only ever sees a complete database.
export async function importToDatabase(
  rootPath: string,
  source: { path: string; body: string },
  databaseRelativePath: string,
  tableName: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ path: string; tableName: string; rowCount: number; sha256: string; size: number }> {
  const mediaType = mediaTypeForPath(source.path) ?? "text/plain";

  const result = await workspaceDatabaseWorker.importData(
    {
      name: basename(source.path),
      mediaType,
      body: source.body,
      tableName,
    },
    options.signal,
  );
  if (options.signal?.aborted) throw new Error("Database import was cancelled.");

  const path = await writeContainedFile(rootPath, databaseRelativePath, result.bytes, "database");
  return {
    path,
    tableName: result.tableName,
    rowCount: result.rowCount,
    sha256: createHash("sha256").update(result.bytes).digest("hex"),
    size: result.bytes.byteLength,
  };
}

// This computer numbers each visible database's operations with its own
// counter in `.dohc/local`, which iCloud Drive skips. The operations log stays
// in `.dohc/databases`, which syncs. Each number comes after both the counter
// and the highest number in the log, which another computer may have raised.
// A counter dohc can't trust could make it give a number out again, so the
// edit refuses and leaves it in place. Once the person removes its folder, the
// next edit starts after the log.
async function operationCounterPath(
  workspace: LocalStateWorkspace,
  databasePath: string,
): Promise<string> {
  const name = `databases/${databaseFolderName(databasePath)}`;
  // Throws, in words that say how to fix it, for a `.dohc` or `.dohc/local` dohc can't trust.
  await readOwnedLocalState(workspace.rootPath, async () => undefined);
  // Refuses until the engine's open has prepared `.dohc/local`. The desktop
  // waits for an open under way before it takes the workspace lease.
  const counterFolder = await localStateFolder(workspace, name, {
    path: `.dohc/local/${name}`,
    lead: "dohc could not use this database's folder in .dohc/local.",
  });
  if (!(await ownedSqliteFiles(counterFolder, OPERATION_COUNTER))) {
    throw new Error(
      `dohc can't trust a file in .dohc/local/${name}. Remove that folder, then try again.`,
    );
  }
  return join(counterFolder, OPERATION_COUNTER);
}

export function createWorkspaceDatabaseAccess(
  workspaceDatabaseWorker: WorkspaceDatabaseWorkerOwner,
) {
  function workerDatabaseReader(signal?: AbortSignal): OwnedWorkspaceDatabaseReader {
    return {
      readPrepared: (path, source) =>
        source.withVerifiedPath((absolutePath) =>
          workspaceDatabaseWorker.readPath({ absolutePath, path, signal }),
        ),
      readBytes: (path, bytes) => workspaceDatabaseWorker.readBytes({ bytes, path, signal }),
      readPagePrepared: (path, source, table, offset) =>
        source.withVerifiedPath((absolutePath) =>
          workspaceDatabaseWorker.readPagePath({
            absolutePath,
            path,
            table,
            offset,
            signal,
          }),
        ),
      readPageBytes: (path, bytes, table, offset) =>
        workspaceDatabaseWorker.readPageBytes({
          bytes,
          path,
          table,
          offset,
          signal,
        }),
    };
  }

  async function editWorkspaceDatabaseInWorker(input: {
    workspace: LocalStateWorkspace;
    relativePath: string;
    edit: DatabaseEdit;
    author: ChangeAuthor;
    nowMs: number;
    operationId?: string;
    signal?: AbortSignal;
  }) {
    const { rootPath } = input.workspace;
    const resolved = await resolveWorkspaceFile(rootPath, input.relativePath);
    if (input.signal?.aborted) throw new Error("Database edit was cancelled.");
    const statePath = await operationCounterPath(input.workspace, resolved.normalized);
    if (input.signal?.aborted) throw new Error("Database edit was cancelled.");
    const source = await prepareWorkspaceFileRead(rootPath, resolved.resolvedPath);
    const storage = await prepareDatabaseStorage(rootPath, resolved.normalized);
    const logPath = databaseOpLogPath(resolved.normalized);
    return source
      .withVerifiedPath((absolutePath) =>
        workspaceDatabaseWorker.editPath({
          absolutePath,
          path: resolved.normalized,
          ...storage,
          statePath,
          edit: input.edit,
          operation: {
            operationId: input.operationId ?? randomUUID(),
            databasePath: resolved.normalized,
            table: input.edit.table,
            op: input.edit.op,
            rowId: String(input.edit.rowId),
            payload: input.edit.payload,
            appliedAt: input.nowMs,
            author: input.author,
          },
          signal: input.signal,
        }),
      )
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== UNCOUNTABLE_LOG_VERSION) throw error;
        throw new Error(
          `A line in ${logPath} has a version dohc can't count past. Remove that line, then try again.`,
        );
      });
  }

  return { workerDatabaseReader, editWorkspaceDatabaseInWorker };
}
