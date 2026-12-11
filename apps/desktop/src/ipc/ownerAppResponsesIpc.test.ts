import { expect, it, vi } from "vitest";
import {
  createOwnerAppResponsesHandler,
  registerOwnerAppResponsesIpc,
} from "./ownerAppResponsesIpc";

const accepted = {
  kind: "accepted",
  acceptanceId: "a",
  objectId: "o",
  momentId: "m",
  publicPrincipalId: "public-a",
  versionId: "main",
  collectionPath: "responses",
  path: "responses/a.json",
  acceptedAtMs: 100,
};
const selection = { workspaceId: "w", grantId: "g", limit: 100 };
function harness() {
  const controller = new AbortController();
  const workspace = { workspaceId: "w", shareView: undefined as unknown };
  let current = true,
    generation = 1;
  const relay = vi.fn(async (): Promise<unknown> => ({
    acceptances: [accepted],
    nextAcceptanceId: null,
  }));
  const undo = vi.fn(async () => ({ status: "deleted" as const, momentId: "deleted-m" }));
  let handler!: (event: { sender: number }, raw: unknown) => unknown;
  registerOwnerAppResponsesIpc({
    registerHandler(_channel, fn) {
      handler = fn;
    },
    assertTrustedSender(event: { sender: number }) {
      if (event.sender !== 1) throw new Error("untrusted");
    },
    async withRendererWorkspaceOperation(_sender, workspaceId, _message, work) {
      if (workspaceId !== workspace.workspaceId) throw new Error("wrong workspace");
      return work({
        workspace,
        signal: controller.signal,
        assertCurrent() {
          if (!current) throw new Error("retired");
        },
      });
    },
    remoteForWorkspace: async () => ({
      credentials: {
        serverUrl: "https://account.test",
        relayUrl: "https://relay.test",
        userId: "owner",
        token: "test",
        email: "owner@test.invalid",
      },
      credentialGeneration: generation,
    }),
    currentCredentialGeneration: () => generation,
    relayJson: relay,
    undoAcceptedResponse: undo,
  });
  return {
    workspace,
    relay,
    undo,
    controller,
    retire() {
      current = false;
    },
    switchCredentials() {
      generation++;
    },
    async invoke(input: unknown, sender = 1) {
      return handler({ sender }, input);
    },
  };
}

it.each(["sender", "workspace", "share-view"])(
  "refuses %s access before reading responses",
  async (kind) => {
    const h = harness();
    if (kind === "share-view") h.workspace.shareView = { shareId: "s" };
    await expect(
      h.invoke(
        { action: "list", ...selection, workspaceId: kind === "workspace" ? "other" : "w" },
        kind === "sender" ? 2 : 1,
      ),
    ).rejects.toThrow();
    expect(h.relay).not.toHaveBeenCalled();
    expect(h.undo).not.toHaveBeenCalled();
  },
);

it("rejects unexpected relay fields and a mismatched holder before deleting", async () => {
  const h = harness();
  h.relay.mockResolvedValueOnce({
    acceptances: [{ ...accepted, privatePrincipalId: "private" }],
    nextAcceptanceId: null,
  });
  await expect(h.invoke({ action: "list", ...selection })).rejects.toThrow();
  await expect(
    h.invoke({
      action: "undo",
      ...selection,
      publicPrincipalId: "public-other",
      operationId: "operation-a",
    }),
  ).rejects.toThrow("selection changed");
  expect(h.undo).not.toHaveBeenCalled();
});

// A removal from the window is the person's own: it names no agent.
it("removes a response from the window with no author", async () => {
  const h = harness();
  await h.invoke({ action: "undo", ...selection, operationId: "operation-a" });
  expect(h.undo).toHaveBeenCalledWith(
    h.workspace,
    expect.objectContaining({ acceptanceId: "a" }),
    undefined,
  );
});

it("removes each response as the agent an agent door names", async () => {
  const workspace = { workspaceId: "w" };
  const undo = vi.fn(async () => ({ status: "deleted" as const, momentId: "deleted-m" }));
  const handler = createOwnerAppResponsesHandler({
    withWorkspaceOperation: (_caller: string, _workspaceId, work) =>
      work({ workspace, signal: new AbortController().signal, assertCurrent() {} }),
    remoteForWorkspace: async () => ({
      credentials: {
        serverUrl: "https://account.test",
        relayUrl: "https://relay.test",
        userId: "owner",
        token: "test",
        email: "owner@test.invalid",
      },
      credentialGeneration: 1,
    }),
    currentCredentialGeneration: () => 1,
    relayJson: async () => ({ acceptances: [accepted], nextAcceptanceId: null }),
    undoAcceptedResponse: undo,
  });
  const author = {
    kind: "agent" as const,
    agentId: "rover",
    onBehalfOf: "owner",
    agentRunId: "run-1",
  };
  await handler("agent", { action: "undo", ...selection, operationId: "operation-a" }, author);
  expect(undo).toHaveBeenCalledWith(
    workspace,
    expect.objectContaining({ acceptanceId: "a", requestId: expect.any(String) }),
    author,
  );
});
