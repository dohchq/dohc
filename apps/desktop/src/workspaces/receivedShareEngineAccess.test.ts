import { describe, expect, it, vi } from "vitest";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import type { EngineRelayClient, EngineRelayWorkspaceClient } from "./engineRelayClient";
import { createReceivedShareEngineAccess } from "./receivedShareEngineAccess";
import type { createCaptureLiveStores } from "./workspaceEngineCaptureLiveStore";

describe("received share engine access", () => {
  it("classifies registered workspace markers by presence and leaves local workspaces ordinary", () => {
    const rememberShareMount = vi.fn();
    const sessions = { rememberShareMount } as unknown as EngineWorkspaceSessions;
    const bind = vi.fn(() => ({}) as EngineRelayWorkspaceClient);
    const access = createReceivedShareEngineAccess({
      sessions: () => sessions,
      relayClient: () => ({ bind }) as Pick<EngineRelayClient, "bind">,
      createStores: vi.fn() as unknown as typeof createCaptureLiveStores,
    });
    const attachmentId = Symbol("registered-workspace");

    expect(
      access.workspaceForRegistered({
        workspaceId: "local-1",
        rootPath: "C:\\local",
        attachmentId,
      }),
    ).toEqual({
      workspaceId: "local-1",
      rootPath: "C:\\local",
      attachmentId,
    });
    expect(rememberShareMount).not.toHaveBeenCalled();

    // A damaged marker still means received share. Treating null as absent
    // would let unreadable registry data silently restore generic capture.
    expect(
      access.workspaceForRegistered({
        workspaceId: "received-1",
        rootPath: "C:\\received",
        attachmentId,
        shareView: null,
      }),
    ).toEqual({
      workspaceId: "received-1",
      rootPath: "C:\\received",
      attachmentId,
      shareMount: true,
    });
    expect(rememberShareMount).toHaveBeenCalledWith({
      workspaceId: "received-1",
      rootPath: "C:\\received",
      attachmentId,
      shareMount: true,
    });

    access.relayForRegistered({
      workspaceId: "received-1",
      rootPath: "C:\\received",
      attachmentId,
      shareView: null,
      relay: { baseUrl: "https://relay.example", token: "secret" },
    });
    expect(bind).toHaveBeenLastCalledWith({
      workspaceId: "received-1",
      rootPath: "C:\\received",
      attachmentId,
      shareMount: true,
      relay: { baseUrl: "https://relay.example", token: "secret" },
    });
  });
});
