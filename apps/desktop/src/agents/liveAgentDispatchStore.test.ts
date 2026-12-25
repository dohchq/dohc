import type { JsonValue, Request, Response } from "@dohc/workspace-engine-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_DISPATCH_RPC_DEADLINE_MS } from "./awaitableAgentDispatchStore";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { createLiveAgentDispatchStore } from "./liveAgentDispatchStore";
import { createSuiteTestScratchSync } from "../workspaces/testTemp";

// EngineWorkspaceSessions.prepareWorkspace lstats the workspace root and requires a
// real directory -- a guarded-location check the relay work added. A synthetic path
// therefore fails ENOENT on every platform, and the hard-coded "C:\..." form could
// never have resolved on Linux either. Use a real temp dir, as its sibling suite does.
const WORKSPACE = {
  workspaceId: "workspace-live-dispatch",
  rootPath: createSuiteTestScratchSync("dohc-live-dispatch-"),
};

const dispatch = {
  workspaceId: WORKSPACE.workspaceId,
  triggerMessageId: "trigger",
  agentId: "default",
  threadId: "thread",
  state: "running" as const,
  runId: "run-fixed",
  attemptCount: 1,
  createdAtMs: 1,
  updatedAtMs: 2,
};

const run = {
  workspaceId: WORKSPACE.workspaceId,
  runId: "run-fixed",
  threadId: "thread",
  triggerMessageId: "trigger",
  agentId: "default",
  command: "codex",
  startedAtMs: 3,
  logPath: "logs/run-fixed/run-fixed.log",
  failureHandled: false,
};

type RequestHandler = (request: Request) => JsonValue | Promise<JsonValue>;

function mockClient(handler: RequestHandler) {
  const requests: Request[] = [];
  return {
    requests,
    close: () => undefined,
    async sendRequest(request: Request): Promise<Response> {
      requests.push(request);
      return { id: request.id, result: await handler(request) };
    },
  };
}

const openSessions: EngineWorkspaceSessions[] = [];

afterEach(async () => {
  await Promise.all(
    openSessions.splice(0).map(async (sessions) => {
      await sessions.closeAll();
    }),
  );
});

describe("live agent dispatch store", () => {
  it("reuses one pre-minted run id until an ambiguous claim resolves", async () => {
    let claimAttempts = 0;
    const client = mockClient((request) => {
      if (request.method === "workspace.open") {
        return { workspace: "handle-claim-retry" };
      }
      if (request.method === "workspace.close") return { closed: true };
      if (request.method !== "chats.dispatch.claimNextPending") {
        throw new Error(`Unexpected request: ${request.method}`);
      }
      claimAttempts += 1;
      if (claimAttempts <= 2) {
        throw {
          code: "transport-error",
          message: "claim response was lost",
        };
      }
      return { dispatch, run, chainDepth: 0 };
    });
    const sessions = new EngineWorkspaceSessions(
      { currentClient: () => client },
      {
        transportRebindAttempts: 2,
        sleep: async () => undefined,
      },
    );
    openSessions.push(sessions);
    const createRunId = vi.fn(() => "run-fixed");
    const { store } = createLiveAgentDispatchStore(WORKSPACE, sessions, {
      createRunId,
    });

    await expect(
      store.claimNextPending(WORKSPACE.workspaceId, {
        agentId: "default",
        command: "codex",
        logPath: "logs/{runId}.log",
      }),
    ).rejects.toMatchObject({ code: "transport-error" });
    await expect(
      store.claimNextPending(WORKSPACE.workspaceId, {
        agentId: "default",
        command: "codex",
        logPath: "logs/{runId}.log",
      }),
    ).resolves.toEqual({ dispatch, run, chainDepth: 0 });

    const claims = client.requests.filter(
      ({ method }) => method === "chats.dispatch.claimNextPending",
    );
    expect(createRunId).toHaveBeenCalledTimes(1);
    expect(claims).toHaveLength(3);
    expect(claims.map(({ params }) => (params as { runId?: JsonValue }).runId)).toEqual([
      "run-fixed",
      "run-fixed",
      "run-fixed",
    ]);
    expect(claims.map(({ params }) => (params as { logPath?: JsonValue }).logPath)).toEqual([
      "logs/run-fixed.log",
      "logs/run-fixed.log",
      "logs/run-fixed.log",
    ]);
    expect(claims.map(({ deadlineMs }) => deadlineMs)).toEqual([
      AGENT_DISPATCH_RPC_DEADLINE_MS,
      AGENT_DISPATCH_RPC_DEADLINE_MS,
      AGENT_DISPATCH_RPC_DEADLINE_MS,
    ]);
  });
});
