import type { AttachedEngineWorkspace } from "@dohc/workspace-engine-client/daemon";
import { folderIdentity, sameFolder, type FolderIdentity } from "./workspaceRootIdentity";

// A new session reads the whole folder again, which finds a change the watcher missed.
export const DISPATCH_SESSION_MAX_AGE_MS = 5 * 60_000;
// The engine allows 64 handles in all. Open homes, share mounts and readers need the rest.
export const MAX_KEPT_DISPATCH_SESSIONS = 16;

/** The engine sessions background sync leaves open between passes of closed workspaces. */
export function createDispatchSessions(
  closeSession: (workspace: AttachedEngineWorkspace) => Promise<void>,
) {
  type Kept = { workspace: AttachedEngineWorkspace; folder: FolderIdentity; openedAtMs: number };
  const kept = new Map<symbol, Kept>();
  const close = async (attachmentId: symbol): Promise<void> => {
    const session = kept.get(attachmentId);
    if (!session) return;
    await closeSession(session.workspace).catch((error) =>
      console.error("[desktop] background session close failed:", error),
    );
    if (kept.get(attachmentId) === session) kept.delete(attachmentId);
  };
  return {
    /** Closes the pass's session unless every check allows keeping it. True when kept. */
    async endPass(workspace: AttachedEngineWorkspace, usable: () => boolean): Promise<boolean> {
      const folder = await folderIdentity(workspace.rootPath);
      const session = kept.get(workspace.attachmentId);
      const young = session && performance.now() - session.openedAtMs < DISPATCH_SESSION_MAX_AGE_MS;
      if (young && sameFolder(session.folder, folder) && usable()) return true;
      kept.delete(workspace.attachmentId);
      await closeSession(workspace);
      // The next session opens after this, so it is never older than this says.
      if (folder && kept.size < MAX_KEPT_DISPATCH_SESSIONS && usable())
        kept.set(workspace.attachmentId, { workspace, folder, openedAtMs: performance.now() });
      return false;
    },
    close,
    closeAll: () => Promise.all([...kept.keys()].map(close)),
    /** Makes the next pass of each workspace close its session. */
    expireAll: () => kept.forEach((session) => (session.openedAtMs = -Infinity)),
    forget: (attachmentId: symbol) => kept.delete(attachmentId),
  };
}
