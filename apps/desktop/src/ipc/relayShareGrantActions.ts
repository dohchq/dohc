import type { z } from "zod";
import { isSharedWithMePath } from "@dohc/workspace-core";
import type { ShareAccess } from "./contracts/fields";
import {
  CreateRelayShareResult,
  type CreateRelaySharePayload,
  InvitationEmail,
  InvitationEmailLimit,
  SharedDocumentLists,
  RelayShareGrantRetuneResponse,
  RelayShareGrantRevokeResponse,
} from "./contracts/shares";
import {
  assertOriginalWorkspace,
  createOwnerRelayShareOperation,
  pushRecordedFirst,
} from "./ownerRelayShareHandler";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import { buildShareCode } from "../workspaces/syncCode";

type Workspace = { workspaceId: string; shareView?: unknown };
type Grant = { shareId: string; grantId: string };

export const SHARED_THEN_CHANGED =
  "Your server session or this window changed after dohc asked to share this, so it may already be shared. Check Sharing in dohc before you share it again.";

/**
 * Share with one person, change one grant's level or end it, for the Share
 * dialog and for agents through the CLI and MCP. A canvas share's Room and
 * lists follow its grant. Only the owner's original workspace asks, and the
 * relay decides.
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
  pushRecorded(workspaceId: string): Promise<void>;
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

  // Selector validation (secret refusal, traversal, caps) is server-side: the
  // relay is the security boundary, and this adds only product copy.
  // `pushed` says the caller already sent what sync recorded.
  const create = async (
    operation: O,
    input: Omit<CreateRelaySharePayload, "workspaceId">,
    options?: { pushed: true },
  ) => {
    if (!input.paths?.length && !input.versionId) {
      throw new Error("Pick a file, folder, or version to share.");
    }
    // No transitive sharing: mounted shares are someone else's files. The
    // relay refuses reserved paths anyway; this says why.
    if (input.paths?.some((path) => isSharedWithMePath(path))) {
      throw new Error(
        "This came to you through a share. Copy it into your own files to share it onward.",
      );
    }
    const { canvas } = input;
    if (canvas && (input.paths?.length !== 1 || input.versionId))
      throw new Error("Share one canvas at a time.");
    return owned(
      operation,
      async (operation, credentials, session) => {
        const { workspaceId } = operation.workspace;
        // A new canvas's Room reaches the relay with what sync recorded, so it
        // can be shared at once. Edit access hosts the shared notes for live
        // editing, which needs their live-editing history.
        const before = options?.pushed
          ? null
          : canvas
            ? "a canvas share"
            : input.access === "edit"
              ? "live hosting"
              : null;
        if (before) await pushRecordedFirst(() => dependencies.pushRecorded(workspaceId), before);
        const base = `/sync/${encodeURIComponent(workspaceId)}`;
        const { recipientEmail, access } = input;
        // A canvas comes with its Room and the lists the owner included, in one relay operation.
        const [path, body] = canvas
          ? [
              `${base}/canvas-shares`,
              { recipientEmail, access, canvasFolder: input.paths![0], ...canvas },
            ]
          : [
              `${base}/shares`,
              {
                recipientEmail,
                access,
                ...(input.paths ? { paths: input.paths } : {}),
                ...(input.versionId ? { versionId: input.versionId } : {}),
              },
            ];
        session.assertCurrent();
        const created = await dependencies
          .relayShareJsonWithCredentials<{
            shareId: string;
            grantId: string;
            browserInvitationUrl?: string;
            canvasInvitationUrl?: string;
            invitationEmail?: unknown;
            invitationEmailLimit?: unknown;
            collections?: unknown;
          }>(credentials, path, { method: "POST", body: JSON.stringify(body) })
          .catch((error: unknown) => {
            // A server from before lists of files could come names the keys it accepts instead.
            if (
              canvas?.collections &&
              error instanceof Error &&
              error.message.startsWith("A canvas share accepts only") &&
              !error.message.includes("collections")
            )
              throw new Error(
                `This server can't share a list whose records are files yet. Update it, or leave out ${canvas.collections.join(", ")}.`,
              );
            throw error;
          });
        // The relay made the share even if this window moved on.
        dependencies.sharesChanged(workspaceId);
        try {
          session.assertCurrent();
        } catch {
          throw new Error(SHARED_THEN_CHANGED);
        }
        const emailed = InvitationEmail.safeParse(created.invitationEmail);
        const limit = InvitationEmailLimit.safeParse(created.invitationEmailLimit);
        const collections = SharedDocumentLists.safeParse(created.collections);
        const invitationEmail = !emailed.success
          ? "unavailable"
          : emailed.data === "limit" && !limit.success
            ? "failed"
            : emailed.data;
        return CreateRelayShareResult.parse({
          shareId: created.shareId,
          grantId: created.grantId,
          browserInvitationUrl: created.browserInvitationUrl,
          canvasInvitationUrl: created.canvasInvitationUrl,
          shareCode: buildShareCode({ shareId: created.shareId, relayUrl: credentials.relayUrl! }),
          recipientEmail: input.recipientEmail,
          invitationEmail,
          ...(invitationEmail === "limit" && limit.success
            ? { invitationEmailLimit: limit.data }
            : {}),
          ...(collections.success ? { collections: collections.data } : {}),
        });
      },
      assertOriginalWorkspace,
    );
  };

  return {
    create,
    retune: (operation: O, input: Grant & { access: ShareAccess }) =>
      post(operation, input, "retune", { access: input.access }, RelayShareGrantRetuneResponse),
    revoke: (operation: O, input: Grant) =>
      post(operation, input, "revoke", {}, RelayShareGrantRevokeResponse),
  };
}
