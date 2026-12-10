import { describe, expect, it, vi } from "vitest";
import { createOwnerRelayShareHandler } from "./ownerRelayShareHandler";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";

function harness() {
  const workspace = {
    workspaceId: "workspace",
    attachmentId: Symbol("attachment"),
  };
  let active = true;
  let generation = 1;
  const withWorkspaceOperation = createRendererWorkspaceOperationRunner({
    currentSession: (_sender: string) => ({
      ...workspace,
      generation: 1,
      isCurrent: () => active,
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
  const invoke = (assertWorkspace?: () => void) =>
    handle(
      "sender",
      workspace.workspaceId,
      async (_operation, credentials, session) => {
        const share = await session.run(() => relay(credentials.token));
        write(share);
        return share;
      },
      assertWorkspace,
    );
  return {
    invoke,
    remoteForWorkspace,
    relay,
    write,
    retire: () => {
      active = false;
    },
    switchAccount: () => {
      generation += 1;
    },
  };
}

describe("owner relay share handlers", () => {
  it("refuses a disallowed workspace before credentials, relay work, or storage", async () => {
    const h = harness();
    await expect(
      h.invoke(() => {
        throw new Error("shared view");
      }),
    ).rejects.toThrow("shared view");
    expect(h.remoteForWorkspace).not.toHaveBeenCalled();
    expect(h.relay).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
  });

  it.each(["retire", "switchAccount"] as const)(
    "rejects %s during credential loading before the relay call",
    async (invalidate) => {
      const h = harness();
      const credentials = Promise.withResolvers<{
        credentials: { token: string };
        credentialGeneration: number;
      }>();
      h.remoteForWorkspace.mockReturnValue(credentials.promise);
      const result = h.invoke();
      h[invalidate]();
      credentials.resolve({
        credentials: { token: "account-one" },
        credentialGeneration: 1,
      });
      await expect(result).rejects.toThrow();
      expect(h.relay).not.toHaveBeenCalled();
      expect(h.write).not.toHaveBeenCalled();
    },
  );
});
