import { expect, it, vi } from "vitest";
import { ShareCopyResult } from "@dohc/workspace-contracts/share-copy";
import { createShareCopyHandler, createShareCopyReader } from "./shareCopyHandler";
import { shareCopyOperations } from "./shareCopyOperations";
import { operationBridge, registerOperations } from "./operationTable";
import { workspaceRemoteMatchesCredentials } from "../workspaces/chatRelayIdentity";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";

const input = { shareId: "share", grantId: "grant" };
const active = {
  workspaceId: "workspace",
  ...input,
  status: "active" as const,
  browserInvitationUrl: "https://share.test/s/edit/grant",
  credentials: "must-not-cross",
};
function harness() {
  let current = true,
    generation = 1;
  let credentials: CloudCredentials | null = {
    serverUrl: "https://account.test",
    relayUrl: "https://relay.test",
    userId: "owner",
    email: "owner@test",
    token: "secret",
  };
  const workspace = { workspaceId: "workspace", shareView: undefined as unknown };
  const relay = vi.fn(
    async (_credentials: CloudCredentials, _path: string): Promise<unknown> => active,
  );
  const remote = vi.fn(async () => {
    if (!credentials) throw Error("Sign in to your server first.");
    // Use the same account/server check as main's remoteForWorkspace.
    if (
      !workspaceRemoteMatchesCredentials(
        { serverUrl: "https://account.test", ownerUserId: "owner" },
        credentials,
      )
    )
      throw Error("Sign in to the account that synced this workspace.");
    return { credentials, credentialGeneration: generation };
  });
  const handler = createShareCopyHandler({
    currentSession: () => ({ workspaceId: workspace.workspaceId, isCurrent: () => current }),
    withRendererWorkspaceOperation: async (_sender: { trusted: boolean }, id, _message, work) => {
      expect(id).toBe(workspace.workspaceId);
      const assertCurrent = () => {
        if (!current) throw Error("workspace changed");
      };
      assertCurrent();
      const result = await work({ workspace, assertCurrent });
      assertCurrent();
      return result;
    },
    remoteForWorkspace: remote,
    currentCredentialGeneration: () => generation,
    relayJson: relay,
  });
  const listeners = new Map<
    string,
    (event: { trusted: boolean }, payload: unknown) => Promise<unknown>
  >();
  registerOperations(
    {
      handle: (channel, listener) => listeners.set(channel, listener),
      assertTrustedSender: (event: { trusted: boolean }) => {
        if (!event.trusted) throw Error("untrusted");
      },
      withActiveWorkspace: async () => {
        throw Error("unexpected boundary");
      },
    },
    shareCopyOperations,
    { getShareCopyDetails: (payload, { event }) => handler(event, payload) },
  );
  const bridge = operationBridge(shareCopyOperations, (channel, payload) =>
    listeners.get(channel)!({ trusted: true }, payload),
  );
  return {
    bridge,
    relay,
    remote,
    workspace,
    listeners,
    retire: () => {
      current = false;
    },
    rotate: () => {
      generation++;
    },
    signOut: () => {
      credentials = null;
    },
    otherAccount: () => {
      credentials = { ...credentials!, userId: "other" };
    },
  };
}
it.each(["workspaceId", "ownerUserId", "userId", "credentials", "relayUrl"])(
  "refuses renderer scope widening through %s before any read",
  async (key) => {
    const h = harness();
    await expect(h.bridge.getShareCopyDetails({ ...input, [key]: "other" })).rejects.toThrow();
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.relay).not.toHaveBeenCalled();
  },
);
it("rejects untrusted senders and received workspaces before reading credentials", async () => {
  const h = harness();
  await expect(
    h.listeners.get("desktop:get-share-copy-details")!({ trusted: false }, input),
  ).rejects.toThrow("untrusted");
  h.workspace.shareView = {};
  await expect(h.bridge.getShareCopyDetails(input)).rejects.toThrow("original workspace");
  expect(h.remote).not.toHaveBeenCalled();
  expect(h.relay).not.toHaveBeenCalled();
});
it("gives the window a canvas's address, and the CLI only the fields it already knows", async () => {
  const h = harness();
  const canvasInvitationUrl = "https://share.test/s/canvas/share";
  h.relay.mockResolvedValue({ ...active, canvasInvitationUrl });
  await expect(h.bridge.getShareCopyDetails(input)).resolves.toMatchObject({ canvasInvitationUrl });
  const forCli = await createShareCopyReader({
    remoteForWorkspace: h.remote,
    currentCredentialGeneration: () => 1,
    relayJson: h.relay,
  })({ workspace: h.workspace, assertCurrent: () => undefined }, input);
  expect(forCli).not.toHaveProperty("canvasInvitationUrl");
  expect(ShareCopyResult.parse(forCli)).toMatchObject({ status: "active" });
});
