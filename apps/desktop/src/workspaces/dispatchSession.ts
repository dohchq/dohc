import { sameFolder, type FolderIdentity } from "./workspaceRootIdentity";

// A new session reads the whole folder again, which finds a change the file
// watcher missed.
export const DISPATCH_SESSION_MAX_AGE_MS = 5 * 60_000;

export interface DispatchSession {
  readonly folder: FolderIdentity | null;
  readonly openedAtMs: number;
}

/**
 * The session a background pass of a closed workspace uses: the kept one, or a
 * new one when the kept one is old or the folder at its path is another or unknown.
 */
export function dispatchSessionFor(
  kept: DispatchSession | null,
  folder: FolderIdentity | null,
  nowMs: number,
): DispatchSession {
  return kept !== null &&
    sameFolder(kept.folder, folder) &&
    nowMs - kept.openedAtMs < DISPATCH_SESSION_MAX_AGE_MS
    ? kept
    : { folder, openedAtMs: nowMs };
}
