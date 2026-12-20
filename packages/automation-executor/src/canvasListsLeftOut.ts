import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";

/** Whether a path is inside a canvas folder, which sits at the workspace root. */
export function inCanvasFolder(path: string): boolean {
  return isCanvasFolder(path.split("/", 1)[0]);
}

/**
 * Which paths a share of `paths` leaves out as canvas list folders, as the
 * relay decides (`listsLeftOut` and `leavesOutBelow` in
 * services/sync-relay/src/shareFilter.ts). A share with a path inside a canvas
 * folder leaves out every list folder the server counts, including folders
 * that once held a list, whether or not the share includes the list (ADR 0023).
 *
 * The answer is null when nothing is left out: no path is inside a canvas
 * folder, or `listFolders` is null because the server didn't list them all.
 * Otherwise it says whether `path`, within the granted path `granted`, is
 * left out. A grant of a left-out folder itself still reaches inside it, so
 * doubt counts as reach.
 */
export function canvasListsLeftOut(
  paths: readonly string[],
  listFolders: readonly string[] | null | undefined,
): ((granted: string, path: string) => boolean) | null {
  if (!listFolders || !paths.some(inCanvasFolder)) return null;
  const folders = listFolders.map(pathCollisionKey);
  const leftOut = (path: string) => {
    const key = pathCollisionKey(path);
    return folders.some((folder) => key === folder || key.startsWith(`${folder}/`));
  };
  return (granted, path) => leftOut(path) && !leftOut(granted);
}
