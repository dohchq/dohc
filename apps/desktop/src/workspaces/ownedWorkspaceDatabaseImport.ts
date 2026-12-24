import { NOT_UTF8_IMPORT, utf8Text } from "@dohc/workspace-contracts/file-text";
import type { ShareViewFiles } from "./shareViewFiles";
import type { ShareViewFilesWorkspaceRecord } from "./shareViewFilesTarget";
import { createOwnedWorkspaceFileReader } from "./ownedWorkspaceFileReader";
import { importToDatabase } from "./workspaceDatabase";

/** Import structured text through the file owner that is authoritative now. */
export async function importOwnedWorkspaceDatabase(input: {
  workspace: ShareViewFilesWorkspaceRecord;
  files: Pick<ShareViewFiles, "read">;
  sourcePath: string;
  databasePath: string;
  tableName: string;
  signal?: AbortSignal;
}): ReturnType<typeof importToDatabase> {
  const source = await createOwnedWorkspaceFileReader({
    workspace: input.workspace,
    files: input.files,
  }).readAsset(input.sourcePath);
  const body = utf8Text(source.bytes);
  if (body === null) throw new Error(NOT_UTF8_IMPORT);
  return importToDatabase(
    input.workspace.rootPath,
    { path: source.path, body },
    input.databasePath,
    input.tableName,
    { signal: input.signal },
  );
}
