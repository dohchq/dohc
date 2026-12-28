import type { ListWorkspaceFilesResult } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

type CanvasFiles = { listing: ListWorkspaceFilesResult; revision?: string | undefined };

export function useCanvasFiles(workspaceId: string, versionId: string) {
  const files = useWorkspaceQuery<CanvasFiles>(useWorkspaceSession(), {
    key: "files:" + versionId,
    manual: true,
    load: async (signal): Promise<CanvasFiles> => {
      // Manual reads start after render. Capture the last accepted pair once,
      // so overlapping reads cannot combine a reply with another walk's names.
      const prior = files.value;
      const reply = await bridge().refreshCanvasFiles({
        workspaceId,
        previousRevision: prior?.revision,
      });
      if (reply.kind === "full") return reply;
      if (prior && prior.revision === reply.revision) {
        return {
          listing: { ...prior.listing, cached: reply.cached, visibility: reply.visibility },
          revision: reply.revision,
        };
      }
      signal.throwIfAborted();
      return { listing: await bridge().listWorkspaceFiles({ workspaceId, allowCached: true }) };
    },
  });
  return files;
}
