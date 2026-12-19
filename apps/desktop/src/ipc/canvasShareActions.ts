import { z } from "zod";
import {
  ShareCanvasResult,
  type ShareGrantInput,
  type ShareLevel,
} from "@dohc/workspace-contracts/canvas-share";
import { RelayShareGrantRetuneResponse, RelayShareGrantRevokeResponse } from "./bridgeContract";
import { assertOriginalWorkspace, createOwnerRelayShareOperation } from "./ownerRelayShareHandler";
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

/**
 * Share a canvas with one person, change their level, or end it, through
 * the relay's canvas share route and the per-share routes the Share dialog
 * uses. Only the owner's original workspace asks, and the relay decides. A
 * refusal comes back in the relay's own words.
 */
export function createCanvasShareActions<W extends Workspace>(dependencies: {
  remoteForWorkspace(
    workspace: W,
    options?: { allowPaused: boolean },
  ): Promise<{ credentials: CloudCredentials; credentialGeneration: number }>;
  currentCredentialGeneration(): number;
  relayResponse(credentials: CloudCredentials, path: string, init: RequestInit): Promise<Response>;
  sharesChanged(workspaceId: string): void;
}) {
  const owned = createOwnerRelayShareOperation<W, Operation<W>, CloudCredentials>({
    remoteForWorkspace: dependencies.remoteForWorkspace,
    credentialGeneration: dependencies.currentCredentialGeneration,
  });
  const post = <T>(
    operation: Operation<W>,
    path: (workspaceId: string) => string,
    body: (workspaceId: string) => object,
    reply: z.ZodType<T>,
    allowPaused = false,
  ) =>
    owned(
      operation,
      async (operation, credentials, session) => {
        const { workspaceId } = operation.workspace;
        const response = await dependencies.relayResponse(credentials, path(workspaceId), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body(workspaceId)),
        });
        const data: unknown = await response.json().catch(() => null);
        // The relay made the change even if this window moved on.
        if (response.ok) dependencies.sharesChanged(workspaceId);
        session.assertCurrent();
        const parsed = reply.safeParse(data);
        if (response.ok && parsed.success) return parsed.data;
        const words = (data as { error?: unknown } | null)?.error;
        throw new Error(
          !response.ok && typeof words === "string" ? words : "dohc could not update this share.",
        );
      },
      assertOriginalWorkspace,
      { allowPaused },
    );
  const grant = (input: ShareGrantInput, step: "retune" | "revoke") => () =>
    `/sync/shares/${encodeURIComponent(input.shareId)}/grants/${encodeURIComponent(input.grantId)}/${step}`;
  return {
    create: (operation: Operation<W>, body: CanvasShareBody) =>
      post(
        operation,
        (workspaceId) => `/sync/${encodeURIComponent(workspaceId)}/canvas-shares`,
        () => body,
        // The reply also names the Room's own share, which the person never addresses.
        z.object(ShareCanvasResult.shape),
      ),
    setLevel: (operation: Operation<W>, input: ShareGrantInput & { level: ShareLevel }) =>
      post(
        operation,
        grant(input, "retune"),
        (workspaceId) => ({ workspaceId, access: input.level }),
        RelayShareGrantRetuneResponse,
      ).then(({ grantId, access, status }) => ({ grantId, access, status })),
    end: (operation: Operation<W>, input: ShareGrantInput) =>
      post(
        operation,
        grant(input, "revoke"),
        (workspaceId) => ({ workspaceId }),
        RelayShareGrantRevokeResponse,
        true,
      ).then(({ grantId, access, status }) => ({ grantId, access, status })),
  };
}
