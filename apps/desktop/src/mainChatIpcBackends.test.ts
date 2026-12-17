import { type Request, type Response } from "@dohc/workspace-engine-client";
import { ChatsLoopbackEngine, ScriptedTransport } from "@dohc/workspace-engine-client/testing";
import { describe, expect, it } from "vitest";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { createDesktopLinkedChatStore } from "./workspaces/liveLinkedChatStore";
import { createTestScratch } from "./workspaces/testTemp";

function loopbackClient(engine: ChatsLoopbackEngine) {
  return new ScriptedTransport(engine, { openWorkspaces: true });
}

describe("desktop linked chat factory", () => {
  it("rebinds_read_calls_after_transport_loss_without_retrying_writes", async () => {
    const rootPath = await createTestScratch("dohc-live-chat-read-retry-");
    const workspace = {
      workspaceId: "workspace-live-read-retry",
      rootPath,
    };
    const engine = new ChatsLoopbackEngine();
    const firstBaseClient = loopbackClient(engine);
    const replacementClient = loopbackClient(engine);
    let currentClient: Pick<ScriptedTransport, "close" | "sendRequest">;
    let failRead = false;
    let failedReadAttempts = 0;
    const firstClient = {
      requests: firstBaseClient.requests,
      close: () => firstBaseClient.close(),
      async sendRequest(request: Request): Promise<Response> {
        if (failRead && request.method === "chats.channels.list") {
          failedReadAttempts += 1;
          currentClient = replacementClient;
          throw Object.assign(new Error("sidecar transport lost"), {
            code: "transport-error" as const,
          });
        }
        return await firstBaseClient.sendRequest(request);
      },
    };
    currentClient = firstClient;
    const sessions = new EngineWorkspaceSessions(
      {
        currentClient: () => currentClient,
      },
      {
        sleep: async () => undefined,
      },
    );
    const store = createDesktopLinkedChatStore(workspace, {
      sessions,
    });

    try {
      const channel = await store.createChannel({
        workspaceId: workspace.workspaceId,
        name: "Recovered",
      });
      failRead = true;

      await expect(store.listChannels({ workspaceId: workspace.workspaceId })).resolves.toEqual([
        expect.objectContaining({ id: channel.id, name: "Recovered" }),
      ]);
      expect(failedReadAttempts).toBe(1);
      expect(replacementClient.requests.map((request) => request.method)).toEqual([
        "workspace.open",
        "chats.channels.list",
      ]);
    } finally {
      await store.close();
    }

    const writeEngine = new ChatsLoopbackEngine();
    const writeFirstBaseClient = loopbackClient(writeEngine);
    const writeReplacementClient = loopbackClient(writeEngine);
    let currentWriteClient: Pick<ScriptedTransport, "close" | "sendRequest">;
    const writeFirstClient = {
      requests: writeFirstBaseClient.requests,
      close: () => writeFirstBaseClient.close(),
      async sendRequest(request: Request): Promise<Response> {
        if (request.method === "chats.channels.create") {
          currentWriteClient = writeReplacementClient;
          throw Object.assign(new Error("write acknowledgement lost"), {
            code: "transport-error" as const,
          });
        }
        return await writeFirstBaseClient.sendRequest(request);
      },
    };
    currentWriteClient = writeFirstClient;
    const writeSessions = new EngineWorkspaceSessions({
      currentClient: () => currentWriteClient,
    });
    const writeStore = createDesktopLinkedChatStore(workspace, {
      sessions: writeSessions,
    });

    try {
      await expect(
        writeStore.createChannel({
          workspaceId: workspace.workspaceId,
          name: "Do not replay",
        }),
      ).rejects.toMatchObject({ code: "transport-error" });
      expect(writeReplacementClient.requests).toEqual([]);
    } finally {
      await writeStore.close();
    }
  });
});
