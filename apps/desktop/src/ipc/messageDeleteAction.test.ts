import { describe, expect, it, vi } from "vitest";
import { createMessageDeleteAction, MESSAGE_DELETE_SHARE_VIEW } from "./messageDeleteAction";
import { messageDeleteOperations } from "./messageDeleteOperations";
import { operationBridge, registerOperations } from "./operationTable";

type Credentials = { userId: string; token: string };
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

function harness(options: { shareView?: unknown } = {}) {
  const workspace = { workspaceId: "ws-1", shareView: options.shareView };
  const relay = vi.fn(
    async (_credentials: Credentials, _path: string, _init: RequestInit): Promise<Response> =>
      json({ messageId: "m-1", threadId: "t-1", deletedAtMs: 1 }),
  );
  const remote = vi.fn(
    async (_workspace: typeof workspace, _options?: { allowPaused: boolean }) => ({
      credentials: { userId: "owner", token: "secret" },
      credentialGeneration: 1,
    }),
  );
  const serverAnswered = vi.fn<() => void>();
  const deleteMessage = createMessageDeleteAction<typeof workspace, Credentials>({
    remoteForWorkspace: remote,
    currentCredentialGeneration: () => 1,
    relayResponse: relay,
    serverAnswered,
  });
  const listeners = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
  registerOperations(
    {
      handle: (channel, listener) => listeners.set(channel, listener),
      assertTrustedSender: () => undefined,
      withActiveWorkspace: async (_event, workspaceId, message, work) => {
        const assertCurrent = () => {
          if (workspaceId !== workspace.workspaceId) throw new Error(message);
        };
        assertCurrent();
        const result = await work({ workspace, assertCurrent });
        assertCurrent();
        return result;
      },
    },
    messageDeleteOperations,
    {
      deleteMessage: ({ threadId, messageId }, { operation }) =>
        deleteMessage(operation as Parameters<typeof deleteMessage>[0], { threadId, messageId }),
    },
  );
  const bridge = operationBridge(messageDeleteOperations, (channel, payload) =>
    listeners.get(channel)!({}, payload),
  );
  return { bridge, relay, serverAnswered };
}

const ask = { workspaceId: "ws-1", threadId: "t-1", messageId: "m-1" };

describe("message delete", () => {
  it("asks the relay to delete the message in the owned workspace", async () => {
    const h = harness();
    await expect(h.bridge.deleteMessage(ask)).resolves.toEqual({ deleted: true });
    const [credentials, path, init] = h.relay.mock.calls[0]!;
    expect(credentials).toEqual({ userId: "owner", token: "secret" });
    expect(path).toBe("/sync/ws-1/chat/messages/m-1/delete");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ threadId: "t-1" });
    expect(h.serverAnswered).toHaveBeenCalledOnce();
  });

  it("refuses a received share view before asking the relay", async () => {
    const h = harness({
      shareView: {
        shareId: "s",
        granterEmail: null,
        genericChatWritable: false,
        grantedSelector: { paths: ["a"], versionId: null, access: "edit" },
      },
    });
    await expect(h.bridge.deleteMessage(ask)).rejects.toThrow(MESSAGE_DELETE_SHARE_VIEW);
    expect(h.relay).not.toHaveBeenCalled();
  });
});
