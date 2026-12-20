import type { z } from "zod";
import {
  RelayShareGrantRetuneResponse,
  RelayShareGrantRevokeResponse,
  type ShareAccess,
} from "./bridgeContract";
import { assertOriginalWorkspace, createOwnerRelayShareOperation } from "./ownerRelayShareHandler";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";

type Workspace = { workspaceId: string; shareView?: unknown };
type Grant = { shareId: string; grantId: string };

/**
 * Change one grant's level or end it, for the Share dialog and for agents
 * through the CLI and MCP. A canvas share's Room and lists follow its grant.
 * Only the owner's original workspace asks, and the relay decides.
 */
export function createRelayShareGrantActions<
  W extends Workspace,
  O extends { workspace: W; assertCurrent(): void },
>(dependencies: {
  remoteForWorkspace(
    workspace: W,
    options?: { allowPaused: boolean },
  ): Promise<{ credentials: CloudCredentials; credentialGeneration: number }>;
  currentCredentialGeneration(): number;
  relayShareJsonWithCredentials<Result>(
    credentials: CloudCredentials,
    path: string,
    init?: RequestInit,
  ): Promise<Result>;
  relayShareErrorCopy(status: number, data: null): string;
  sharesChanged(workspaceId: string): void;
}) {
  const owned = createOwnerRelayShareOperation<W, O, CloudCredentials>({
    remoteForWorkspace: dependencies.remoteForWorkspace,
    credentialGeneration: dependencies.currentCredentialGeneration,
  });
  const post = <T extends { ok: true }>(
    operation: O,
    grant: Grant,
    step: "retune" | "revoke",
    body: object,
    reply: z.ZodType<T>,
  ) =>
    owned(
      operation,
      async (operation, credentials, session) => {
        const { workspaceId } = operation.workspace;
        const result = await session.run(async () => {
          const answer = await dependencies.relayShareJsonWithCredentials<unknown>(
            credentials,
            `/sync/shares/${encodeURIComponent(grant.shareId)}/grants/${encodeURIComponent(grant.grantId)}/${step}`,
            { method: "POST", body: JSON.stringify({ workspaceId, ...body }) },
          );
          // The relay made the change even if this window moved on.
          dependencies.sharesChanged(workspaceId);
          return answer;
        });
        const parsed = reply.safeParse(result);
        if (!parsed.success) throw new Error(dependencies.relayShareErrorCopy(500, null));
        const { ok: _ok, ...changed } = parsed.data;
        return changed;
      },
      assertOriginalWorkspace,
      step === "revoke" ? { allowPaused: true } : undefined,
    );
  return {
    retune: (operation: O, input: Grant & { access: ShareAccess }) =>
      post(operation, input, "retune", { access: input.access }, RelayShareGrantRetuneResponse),
    revoke: (operation: O, input: Grant) =>
      post(operation, input, "revoke", {}, RelayShareGrantRevokeResponse),
  };
}
