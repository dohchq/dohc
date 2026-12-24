import { bridge } from "../bridge";

/**
 * Null when a file's version is the one open in this workspace, or the
 * sentence that says where the file is instead. A failed read throws.
 */
export async function versionRefusal(
  workspaceId: string,
  file: { path: string; versionId: string },
): Promise<string | null> {
  const { versions, activeVersionId } = await bridge().listWorkspaceVersions({ workspaceId });
  if (file.versionId === activeVersionId) return null;
  const version = versions.find(({ id }) => id === file.versionId);
  return version
    ? `The file "${file.path}" is in the version "${version.name}". To open it, ask your agent to switch to that version, or run dohc version switch with its name.`
    : `The file "${file.path}" is not in the open version.`;
}
