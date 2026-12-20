import { z } from "zod";
import {
  ShareCanvasResult,
  ShareGrantResult,
  type ShareGrantInput,
  type ShareLevel,
  type ShareLevelInput,
} from "@dohc/workspace-contracts/canvas-share";
import { assertOriginalWorkspace, createOwnerRelayShareOperation } from "./ownerRelayShareHandler";
import { createRelayShareGrantActions } from "./relayShareGrantActions";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";

// What POST /sync/:workspaceId/canvas-shares takes (canvasShareRoutes.ts).
export type CanvasShareBody = {
  canvasFolder: string;
  channelWireId: string;
  access: ShareLevel;
  subjectName: string;
  lists: { datasetId: string; operationIds: string[]; revision: number; revisionSha256: string }[];
  recipientEmail: string;
};

type Workspace = { workspaceId: string; shareView?: unknown };
type Operation<W> = { workspace: W; assertCurrent(): void };
// The replies also name the Room's own share and the grant's history and undo,
// which the caller never addresses.
const CreateReply = z.object(ShareCanvasResult.shape);
const Changed = z.object(ShareGrantResult.shape);

/**
 * Share a canvas with one person through the relay's canvas share route, and
 * change or end a share through the routes the Share dialog uses, for agents
 * through the CLI and MCP. A refusal to share comes back in the relay's words.
 */
export function createCanvasShareActions<W extends Workspace>(
  dependencies: Parameters<typeof createRelayShareGrantActions<W, Operation<W>>>[0] & {
    relayResponse(
      credentials: CloudCredentials,
      path: string,
      init: RequestInit,
    ): Promise<Response>;
  },
) {
  const owned = createOwnerRelayShareOperation<W, Operation<W>, CloudCredentials>({
    remoteForWorkspace: dependencies.remoteForWorkspace,
    credentialGeneration: dependencies.currentCredentialGeneration,
  });
  const grants = createRelayShareGrantActions<W, Operation<W>>(dependencies);
  return {
    create: (operation: Operation<W>, body: CanvasShareBody) =>
      owned(
        operation,
        async (operation, credentials, session) => {
          const { workspaceId } = operation.workspace;
          const response = await dependencies.relayResponse(
            credentials,
            `/sync/${encodeURIComponent(workspaceId)}/canvas-shares`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
          );
          const data: unknown = await response.json().catch(() => null);
          // The relay made the change even if this window moved on.
          if (response.ok) dependencies.sharesChanged(workspaceId);
          session.assertCurrent();
          const parsed = CreateReply.safeParse(data);
          if (response.ok && parsed.success) return parsed.data;
          const words = (data as { error?: unknown } | null)?.error;
          throw new Error(
            !response.ok && typeof words === "string" ? words : "dohc could not share this canvas.",
          );
        },
        assertOriginalWorkspace,
      ),
    setLevel: async (operation: Operation<W>, input: ShareLevelInput) =>
      Changed.parse(await grants.retune(operation, { ...input, access: input.level })),
    end: async (operation: Operation<W>, input: ShareGrantInput) =>
      Changed.parse(await grants.revoke(operation, input)),
  };
}
