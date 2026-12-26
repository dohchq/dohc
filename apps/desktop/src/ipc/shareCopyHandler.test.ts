import { expect, it, vi } from "vitest";
import { createShareCopyHandler } from "./shareCopyHandler";
import { shareCopyOperations } from "./shareCopyOperations";
import { operationTablesBridge } from "./operationTableChannels";
import { registerOperations } from "./operationTable";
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
  const credentials: CloudCredentials = {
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
  const remote = vi.fn(async () => ({ credentials, credentialGeneration: 1 }));
  const handler = createShareCopyHandler({
    currentSession: () => ({ workspaceId: workspace.workspaceId, isCurrent: () => true }),
    withRendererWorkspaceOperation: async (_sender: { trusted: boolean }, id, _message, work) => {
      expect(id).toBe(workspace.workspaceId);
      return work({ workspace, assertCurrent: () => undefined });
    },
    remoteForWorkspace: remote,
    currentCredentialGeneration: () => 1,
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
  const bridge = operationTablesBridge((channel, payload) =>
    listeners.get(channel)!({ trusted: true }, payload),
  );
  return { bridge, relay, remote, workspace, listeners };
}
it("refuses a relay address from the window before any read", async () => {
  const h = harness();
  await expect(
    h.bridge.getShareCopyDetails({ ...input, ["relayUrl" as string]: "other" }),
  ).rejects.toThrow();
  expect(h.remote).not.toHaveBeenCalled();
  expect(h.relay).not.toHaveBeenCalled();
});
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
