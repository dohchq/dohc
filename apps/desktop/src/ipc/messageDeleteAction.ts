import {
  MESSAGE_DELETE_OFFLINE,
  MESSAGE_DELETE_REFUSED,
  MESSAGE_DELETE_ROUTE,
} from "@dohc/security-contract/message-delete";
import { createOwnerRelayShareOperation } from "./ownerRelayShareHandler";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";

type DeleteWorkspace = { workspaceId: string; shareView?: unknown };
type DeleteOperation<Workspace> = { workspace: Workspace; assertCurrent(): void };

export const MESSAGE_DELETE_SHARE_VIEW = "Only the workspace's owner deletes its messages.";

function assertOwnedWorkspace(workspace: DeleteWorkspace): void {
  if (shareViewIsPresent(workspace.shareView)) throw new Error(MESSAGE_DELETE_SHARE_VIEW);
}

/**
 * Delete a message in a Group or a file's Comments of a workspace this
 * computer owns, for the app and for agents through the CLI and MCP. Main
 * names the workspace the caller's operation holds and the account it syncs
 * with; the relay decides. `beforeSend` runs just before the delete goes to
 * the relay, and refuses it by throwing.
 */
export function createMessageDeleteAction<Workspace extends DeleteWorkspace, Credentials>(dependencies: {
  remoteForWorkspace(
    workspace: Workspace,
    options?: { allowPaused: boolean },
  ): Promise<{ credentials: Credentials; credentialGeneration: number }>;
  currentCredentialGeneration(): number;
  /** One relay request with the signed-in account's bearer. Resolves with any status; rejects when the server is unreachable. */
  relayResponse(credentials: Credentials, path: string, init: RequestInit): Promise<Response>;
  /** The relay answered, so a sync that last found it unreachable tries again now. */
  serverAnswered(): void;
}) {
  const relayOperation = createOwnerRelayShareOperation<
    Workspace,
    DeleteOperation<Workspace>,
    Credentials
  >({
    remoteForWorkspace: dependencies.remoteForWorkspace,
    credentialGeneration: dependencies.currentCredentialGeneration,
  });

  return function deleteMessage(
    operation: DeleteOperation<Workspace>,
    message: { threadId: string; messageId: string },
    options?: { beforeSend?(): void },
  ): Promise<{ deleted: true }> {
    return relayOperation(
      operation,
      async (operation, credentials, session) => {
        // The copy shows the deleted line when it pulls the delete, which
        // the relay wakes it for.
        options?.beforeSend?.();
        const path = MESSAGE_DELETE_ROUTE.replace(
          ":workspaceId",
          encodeURIComponent(operation.workspace.workspaceId),
        ).replace(":messageId", encodeURIComponent(message.messageId));
        let response: Response;
        try {
          response = await dependencies.relayResponse(credentials, path, {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify({ threadId: message.threadId }),
          });
        } catch {
          session.assertCurrent();
          throw new Error(MESSAGE_DELETE_OFFLINE);
        }
        dependencies.serverAnswered();
        await response.body?.cancel().catch(() => undefined);
        session.assertCurrent();
        // The relay answers not-found to every refusal.
        if (response.status === 404) throw new Error(MESSAGE_DELETE_REFUSED);
        if (response.status === 429)
          throw new Error("The server is busy. Try again in a minute.");
        if (response.status !== 200)
          throw new Error(`The server answered ${response.status}. Try again.`);
        return { deleted: true as const };
      },
      assertOwnedWorkspace,
      { allowPaused: true },
    );
  };
}
