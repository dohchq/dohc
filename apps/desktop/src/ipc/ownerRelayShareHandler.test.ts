import { describe, expect, it, vi } from "vitest";
import { createOwnerRelayShareHandler } from "./ownerRelayShareHandler";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";

function harness() {
  const workspace = {
    workspaceId: "workspace",
    attachmentId: Symbol("attachment"),
  };
  let generation = 1;
  const withWorkspaceOperation = createRendererWorkspaceOperationRunner({
    currentSession: (_sender: string) => ({
      ...workspace,
      generation: 1,
      isCurrent: () => true,
    }),
    withPhysicalOperation: async <Result>(
      _workspaceId: string,
      work: (operation: {
        workspace: typeof workspace;
        state: object;
        signal: AbortSignal;
        assertCurrent(): void;
      }) => Result | Promise<Result>,
    ) =>
      work({
        workspace,
        state: {},
        signal: new AbortController().signal,
        assertCurrent() {},
      }),
  });
  const remoteForWorkspace = vi.fn(async () => ({
    credentials: { token: "account-one" },
    credentialGeneration: generation,
  }));
  const handle = createOwnerRelayShareHandler({
    withWorkspaceOperation,
    remoteForWorkspace,
    credentialGeneration: () => generation,
  });
  const relay = vi.fn(async (_token: string) => "share");
  const write = vi.fn();
  const invoke = () =>
    handle("sender", workspace.workspaceId, async (_operation, credentials, session) => {
      const share = await session.run(() => relay(credentials.token));
      write(share);
      return share;
    });
  return {
    invoke,
    remoteForWorkspace,
    relay,
    write,
    switchAccount: () => {
      generation += 1;
    },
  };
}

describe("owner relay share handlers", () => {
  it("rejects an account switch during credential loading before the relay call", async () => {
    const h = harness();
    const credentials = Promise.withResolvers<{
      credentials: { token: string };
      credentialGeneration: number;
    }>();
    h.remoteForWorkspace.mockReturnValue(credentials.promise);
    const result = h.invoke();
    h.switchAccount();
    credentials.resolve({
      credentials: { token: "account-one" },
      credentialGeneration: 1,
    });
    await expect(result).rejects.toThrow();
    expect(h.relay).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
  });
});
