import { z } from "zod";

const OWNER_PASS_WAIT_MS = 30_000;

const IdleRetire = z.object({ status: z.enum(["retired", "active", "unsettled"]) });

export function createIdleLiveHostingRelease(options: {
  synced(workspaceId: string): boolean;
  objectIdFor(
    workspace: { workspaceId: string; rootPath: string },
    path: string,
  ): Promise<string | null>;
  retire(workspaceId: string, objectId: string): Promise<unknown>;
  ownerPassed(workspaceId: string, signal: AbortSignal): Promise<void>;
  onError(error: unknown): void;
}) {
  return async (
    workspace: { workspaceId: string; rootPath: string },
    path: string,
  ): Promise<boolean> => {
    if (!options.synced(workspace.workspaceId)) return false;
    try {
      const objectId = await options.objectIdFor(workspace, path);
      if (!objectId) return false;
      const answer = IdleRetire.parse(await options.retire(workspace.workspaceId, objectId));
      if (answer.status !== "retired") return false;
      await options.ownerPassed(workspace.workspaceId, AbortSignal.timeout(OWNER_PASS_WAIT_MS));
      return true;
    } catch (error) {
      options.onError(error);
      return false;
    }
  };
}
