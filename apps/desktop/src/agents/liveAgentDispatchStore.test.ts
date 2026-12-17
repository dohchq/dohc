import type { JsonValue, Request, Response } from "@dohc/workspace-engine-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_DISPATCH_RPC_DEADLINE_MS } from "./awaitableAgentDispatchStore";
import {
  EngineWorkspaceRebindError,
  EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import {
  TERMINAL_DISPATCH_DEADLINE_MS,
  createLiveAgentDispatchStore,
} from "./liveAgentDispatchStore";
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

  it("verifies an ambiguously committed interrupted-run requeue", async () => {
    let requeueAttempts = 0;
    const client = mockClient((request) => {
      if (request.method === "workspace.open") {
        return { workspace: `handle-requeue-${requeueAttempts}` };
      }
      if (request.method === "workspace.close") return { closed: true };
      if (request.method === "chats.dispatch.requeueFailedTrigger") {
        requeueAttempts += 1;
        if (requeueAttempts === 1) {
          throw {
            code: "transport-error",
            message: "requeue response was lost after commit",
          };
        }
        return false;
      }
      if (request.method === "chats.dispatch.listPending") {
        return {
          dispatches: [{ ...dispatch, state: "pending" }],
          nextCursor: null,
        };
      }
      throw new Error(`Unexpected request: ${request.method}`);
    });
    const sessions = new EngineWorkspaceSessions(
      { currentClient: () => client },
      { sleep: async () => undefined },
    );
    openSessions.push(sessions);
    const handle = createLiveAgentDispatchStore(WORKSPACE, sessions);

    await expect(
      handle.requeueFailedTrigger({
        workspaceId: WORKSPACE.workspaceId,
        triggerMessageId: dispatch.triggerMessageId,
        agentId: dispatch.agentId,
        runId: run.runId,
      }),
    ).resolves.toBe(true);

    const requests = client.requests.filter(
      ({ method }) => method === "chats.dispatch.requeueFailedTrigger",
    );
    expect(requests).toHaveLength(2);
    expect(requests.map(({ deadlineMs }) => deadlineMs)).toEqual([
      TERMINAL_DISPATCH_DEADLINE_MS,
      TERMINAL_DISPATCH_DEADLINE_MS,
    ]);
  });

  it("live_dispatch_rejects_a_corrupt_dispatch_decode", async () => {
    const client = mockClient((request) =>
      request.method === "workspace.open"
        ? { workspace: "handle-1" }
        : request.method === "workspace.close"
          ? { closed: true }
          : { dispatches: [{ ...dispatch, attemptCount: "1" }], nextCursor: null },
    );
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    openSessions.push(sessions);
    const { store } = createLiveAgentDispatchStore(WORKSPACE, sessions);

    await expect(store.listPending(WORKSPACE.workspaceId)).rejects.toMatchObject({
      name: "ProtocolShapeError",
    });
  });

  it("workspace_sessions_surface_typed_error_when_reopen_fails", async () => {
    let opened = false;
    const client = mockClient((request) => {
      if (request.method === "workspace.open") {
        if (!opened) {
          opened = true;
          return { workspace: "handle-1" };
        }
        throw {
          wireError: {
            code: "WORKSPACE_UNAVAILABLE",
            message: "workspace remains unavailable",
            retry: "afterReconnect",
          },
        };
      }
      if (request.method === "workspace.close") return { closed: true };
      throw {
        wireError: {
          code: "WORKSPACE_UNAVAILABLE",
          message: "stale workspace handle",
          retry: "afterReconnect",
        },
      };
    });
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    openSessions.push(sessions);
    const { store } = createLiveAgentDispatchStore(WORKSPACE, sessions);

    await expect(store.getRunRecord(run.runId)).rejects.toBeInstanceOf(EngineWorkspaceRebindError);
  });
});
