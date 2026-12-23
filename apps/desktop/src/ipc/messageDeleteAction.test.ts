import { describe, expect, it, vi } from "vitest";
import {
  MESSAGE_DELETE_OFFLINE,
  MESSAGE_DELETE_REFUSED,
} from "@dohc/security-contract/message-delete";
import { createMessageDeleteAction, MESSAGE_DELETE_SHARE_VIEW } from "./messageDeleteAction";
import { messageDeleteOperations, MESSAGE_DELETE_INACTIVE_MESSAGE } from "./messageDeleteOperations";
import { operationBridge, registerOperations } from "./operationTable";
import { deferred } from "../testing/deferred";

type Credentials = { userId: string; token: string };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function harness(options: { shareView?: unknown } = {}) {
  let generation = 1,
    open = true;
  const workspace = { workspaceId: "ws-1", shareView: options.shareView };
  const relay = vi.fn(
    async (_credentials: Credentials, _path: string, _init: RequestInit): Promise<Response> =>
      json({ messageId: "m-1", threadId: "t-1", deletedAtMs: 1 }),
  );
  const remote = vi.fn(
    async (_workspace: typeof workspace, _options?: { allowPaused: boolean }) => ({
      credentials: { userId: "owner", token: "secret" },
      credentialGeneration: generation,
    }),
  );
  const serverAnswered = vi.fn<() => void>();
  const deleteMessage = createMessageDeleteAction<typeof workspace, Credentials>({
    remoteForWorkspace: remote,
    currentCredentialGeneration: () => generation,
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
          if (!open || workspaceId !== workspace.workspaceId) throw new Error(message);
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
  return {
    bridge,
    deleteMessage,
    workspace,
    relay,
    remote,
    serverAnswered,
    rotate: () => {
      generation++;
    },
    close: () => {
      open = false;
    },
  };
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

  it("says a refused delete is gone or not yours, and an unreachable server needs a connection", async () => {
    const h = harness();
    h.relay.mockResolvedValueOnce(json({ error: "not found" }, 404));
    await expect(h.bridge.deleteMessage(ask)).rejects.toThrow(MESSAGE_DELETE_REFUSED);
    h.relay.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(h.bridge.deleteMessage(ask)).rejects.toThrow(MESSAGE_DELETE_OFFLINE);
  });

  it("drops an answer that arrives after the account changed", async () => {
    const h = harness();
    const answer = deferred<Response>();
    h.relay.mockReturnValueOnce(answer.promise);
    const pending = h.bridge.deleteMessage(ask);
    await vi.waitFor(() => expect(h.relay).toHaveBeenCalled());
    h.rotate();
    answer.resolve(json({}));
    await expect(pending).rejects.toThrow("Your server session changed. Try again.");
  });

  it("drops an answer that arrives after the window changed workspaces", async () => {
    const h = harness();
    const answer = deferred<Response>();
    h.relay.mockReturnValueOnce(answer.promise);
    const pending = h.bridge.deleteMessage(ask);
    await vi.waitFor(() => expect(h.relay).toHaveBeenCalled());
    h.close();
    answer.resolve(json({}));
    await expect(pending).rejects.toThrow(MESSAGE_DELETE_INACTIVE_MESSAGE);
  });

  it("checks the delete again once the server session is ready, before asking the relay", async () => {
    const h = harness();
    const ready = deferred<Awaited<ReturnType<typeof h.remote>>>();
    h.remote.mockReturnValueOnce(ready.promise);
    let allowed = true;
    const beforeSend = vi.fn(() => {
      if (!allowed) throw new Error("Not now.");
    });
    const pending = h.deleteMessage(
      { workspace: h.workspace, assertCurrent: () => {} },
      { threadId: "t-1", messageId: "m-1" },
      { beforeSend },
    );
    await vi.waitFor(() => expect(h.remote).toHaveBeenCalled());
    allowed = false;
    ready.resolve({ credentials: { userId: "owner", token: "secret" }, credentialGeneration: 1 });
    await expect(pending).rejects.toThrow("Not now.");
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(h.relay).not.toHaveBeenCalled();
  });

  it("refuses a malformed request before main runs it", async () => {
    const h = harness();
    await expect(h.bridge.deleteMessage({ ...ask, messageId: "" })).rejects.toThrow();
    await expect(
      h.bridge.deleteMessage({ ...ask, threadId: "t".repeat(513) }),
    ).rejects.toThrow();
    expect(h.relay).not.toHaveBeenCalled();
  });
});
