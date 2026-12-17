// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIpcPresenceTransport } from "./ipcPresenceTransport";
import type { PresenceScopeInput } from "../../ipc/bridgeContract";

// The IPC-proxied presence transport. It must forward the scope, carry
// no relay token, normalize the snapshot, and abort an in-flight poll over IPC
// (presenceCancel) so a workspace switch can't leak a request or repaint stale.

const SCOPE: PresenceScopeInput = { kind: "workspace", workspaceId: "ws-a" };
const INCARNATION_ID = "123e4567-e89b-42d3-a456-426614174000";

const bridgeMock = {
  presencePublish: vi.fn(),
  presencePoll: vi.fn(),
  presenceCancel: vi.fn(),
};

beforeEach(() => {
  bridgeMock.presencePublish.mockReset();
  bridgeMock.presencePoll.mockReset();
  bridgeMock.presenceCancel.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createIpcPresenceTransport", () => {
  it("carries no relay token: only scope/topic/clientId cross the IPC boundary", async () => {
    bridgeMock.presencePublish.mockResolvedValue({
      ok: true,
      snapshot: { version: 0, peers: [] },
    });
    const transport = createIpcPresenceTransport(SCOPE);
    await transport.publish({
      topic: "t",
      clientId: "me",
      incarnationId: INCARNATION_ID,
      state: { displayName: "Me" },
    });
    const arg = JSON.stringify(bridgeMock.presencePublish.mock.calls[0][0]);
    expect(arg).not.toMatch(/token|bearer|authorization/i);
  });
});
