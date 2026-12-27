import { join } from "node:path";
import { DOHC_TRASH_GUARD } from "@dohc/workspace-core";
import {
  localStateFolder,
  LocalStateUnavailableError,
  type LocalStateWorkspace,
} from "./workspaceLocalState";

/** The workspace trash as a person sees it, from the workspace's root. */
export const WORKSPACE_TRASH = ".dohc/local/trash";

/** Where a staged entry is, for a reader that has already found the trash. */
export const stagedTrashEntry = (rootPath: string, staged: string) =>
  join(rootPath, ".dohc", "local", "trash", staged);

/**
 * The workspace trash for a writer, made when missing. Refuses with
 * LocalStateUnavailableError, saying it did not `what`, unless the engine's
 * current open prepared `.dohc/local`. Refuses anything at the path but a
 * folder in the workspace only this user can change.
 */
export async function workspaceTrashForWrite(
  workspace: LocalStateWorkspace,
  what: string,
): Promise<string> {
  try {
    return await localStateFolder(workspace, "trash", DOHC_TRASH_GUARD);
  } catch (error) {
    if (error instanceof LocalStateUnavailableError) {
      throw error.forAction(what, "this workspace's trash");
    }
    throw error;
  }
}
