import { z } from "zod";
import {
  ShareGrantResult,
  type ShareCanvasResult,
  type ShareGrantInput,
  type ShareLevel,
  type ShareLevelInput,
} from "@dohc/workspace-contracts/canvas-share";
import { assertOriginalWorkspace } from "./ownerRelayShareHandler";
import { createRelayShareGrantActions } from "./relayShareGrantActions";

// What a canvas share names besides its folder (canvasShareRoutes.ts).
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
const Changed = z.object(ShareGrantResult.shape);

/**
 * Share a canvas with one person, and change or end a share, through the
 * Share dialog's actions, for agents through the CLI and MCP.
 */
export function createCanvasShareActions<W extends Workspace>(
  dependencies: Parameters<typeof createRelayShareGrantActions<W, Operation<W>>>[0] & {
    // The incoming webhooks a share of these paths would pause, as the Share dialog warns.
    webhooksAShareWouldPause(
      workspaceId: string,
      paths: readonly string[],
    ): Promise<Array<{ name: string; collectionPath: string }> | "unknown">;
  },
) {
  const grants = createRelayShareGrantActions<W, Operation<W>>(dependencies);
  return {
    create: async (
      operation: Operation<W>,
      body: CanvasShareBody,
    ): Promise<Omit<ShareCanvasResult, "canvas">> => {
      assertOriginalWorkspace(operation.workspace);
      const { canvasFolder, recipientEmail, access, ...canvas } = body;
      // Asked first: once shared, the relay has paused them.
      const paused = await dependencies
        .webhooksAShareWouldPause(operation.workspace.workspaceId, [canvasFolder])
        .catch(() => "unknown" as const);
      const shared = await grants.create(operation, {
        recipientEmail,
        access,
        paths: [canvasFolder],
        canvas,
      });
      return {
        shareId: shared.shareId,
        grantId: shared.grantId,
        access,
        ...(shared.browserInvitationUrl
          ? { browserInvitationUrl: shared.browserInvitationUrl }
          : {}),
        invitationEmail: shared.invitationEmail,
        ...(shared.invitationEmailLimit
          ? { invitationEmailLimit: shared.invitationEmailLimit }
          : {}),
        ...(paused === "unknown"
          ? { webhooksUnchecked: true as const }
          : paused.length > 0
            ? {
                pausedWebhooks: paused.map(({ name, collectionPath }) => ({
                  name,
                  collectionPath,
                })),
              }
            : {}),
      };
    },
    setLevel: async (operation: Operation<W>, input: ShareLevelInput) =>
      Changed.parse(await grants.retune(operation, { ...input, access: input.level })),
    end: async (operation: Operation<W>, input: ShareGrantInput) =>
      Changed.parse(await grants.revoke(operation, input)),
  };
}
