import { z } from "zod";
import {
  ShareCanvasResult,
  ShareGrantResult,
  type ShareGrantInput,
  type ShareLevel,
  type ShareLevelInput,
} from "@dohc/workspace-contracts/canvas-share";
import { assertOriginalWorkspace, createOwnerRelayShareOperation } from "./ownerRelayShareHandler";
import { pushRecordedFirst } from "./relaySharesIpc";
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
const CreateReply = z.object(ShareCanvasResult.omit({ canvas: true }).shape);
const Changed = z.object(ShareGrantResult.shape);
export const SHARED_THEN_CHANGED =
  "Your server session or this window changed after dohc asked to share this canvas, so it may already be shared. Check Sharing in dohc before you share it again.";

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
    // Says to sign in again when this answer ended the session that asked.
    throwIfEnded(response: Response): void;
    pushRecorded(workspaceId: string): Promise<void>;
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
          // The relay shares a Room only once it has the Room's channel.
          await pushRecordedFirst(() => dependencies.pushRecorded(workspaceId), "a canvas share");
          session.assertCurrent();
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
          dependencies.throwIfEnded(response);
          try {
            session.assertCurrent();
          } catch (error) {
            throw response.ok ? new Error(SHARED_THEN_CHANGED) : error;
          }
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
