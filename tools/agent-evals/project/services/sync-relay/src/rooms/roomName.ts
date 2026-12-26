/** The relay's name for a workspace file's room. */
export function roomName(workspaceId: string, path: string): string {
  return `${workspaceId}/${path.toLowerCase()}`;
}
