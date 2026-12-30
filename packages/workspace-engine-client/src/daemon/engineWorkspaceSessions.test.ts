import { lstat, mkdtemp, mkdir, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonRefusalError, type DaemonErrorCode } from "../live/daemonLiveAdapter";
import type { Event, Request, Response, WorkspaceHandle } from "../protocol";
import { EngineClientError } from "./engineClient";
import { type EngineDaemonClient } from "./engineDaemonLifecycle";
import { keepEngineRunScope } from "./engineRunScope";
import {
  EngineWorkspaceRebuildingError,
  EngineWorkspaceRetryDeadlineError,
  EngineWorkspaceSessions,
  EngineWorkspaceShuttingDownError,
  isEngineWorkspaceOpenRefusedError,
} from "./engineWorkspaceSessions";

// What the real client throws when the daemon's transport drops
// (`engineClient.ts` — "transport-error"). The retry gate duck-types on
// `.code`, so a bare `{ code: "transport-error" }` also passes it; using the
// real class keeps the ladder under test from depending on a value that is
// looser than anything the transport can produce.
function transportFailure(): EngineClientError {
  return new EngineClientError("transport-error", "Engine transport failed.");
}

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })),
  );
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-engine-sessions-"));
  roots.push(root);
  return root;
}

async function tempWorkspace(workspaceId = "workspace-sessions-test") {
  return { workspaceId, rootPath: await tempRoot() };
}

// A joined copy's rebuild holds the workspace, whichever attachment has it
// open: the open binding closes once its run ends, nothing opens it again,
// and the release lets the next run open it.
it("holds every session of a workspace closed for its rebuild", async () => {
  const workspace = { ...(await tempWorkspace()), attachmentId: Symbol("window") };
  const client = new MockClient("held", { localStateReady: true });
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => client },
    {
      sleep: async () => undefined,
      workspaceOpenDeadlineMs: 60_000,
    },
  );
  const running = Promise.withResolvers<void>();
  const run = sessions.run(workspace, async () => {
    await running.promise;
  });
  await vi.waitFor(() =>
    expect(client.requests.map((request) => request.method)).toEqual(["workspace.open"]),
  );
  const holding = sessions.holdForRebuild(workspace.workspaceId);
  await Promise.resolve();
  expect(client.requests.map((request) => request.method)).toEqual(["workspace.open"]);
  running.resolve();
  await run;
  await holding;
  expect(client.requests.map((request) => request.method)).toEqual([
    "workspace.open",
    "workspace.close",
  ]);
  await expect(sessions.run(workspace, async () => undefined)).rejects.toEqual(
    new EngineWorkspaceRebuildingError(workspace.workspaceId),
  );
  await expect(
    sessions.run(
      { workspaceId: workspace.workspaceId, rootPath: workspace.rootPath },
      async () => undefined,
    ),
  ).rejects.toEqual(new EngineWorkspaceRebuildingError(workspace.workspaceId));
  expect(client.requests.map((request) => request.method)).toEqual([
    "workspace.open",
    "workspace.close",
  ]);
  sessions.releaseRebuildHold(workspace.workspaceId);
  await sessions.run(workspace, async () => undefined);
  expect(client.requests.map((request) => request.method)).toEqual([
    "workspace.open",
    "workspace.close",
    "workspace.open",
  ]);
  await sessions.closeAll();
});

it("reports the current binding's .dohc/local readiness only while that open stands", async () => {
  const workspace = await tempWorkspace();
  const ready = new MockClient("ready", { localStateReady: true });
  const unmarked = new MockClient("unmarked", { localStateReady: false });
  const silent = new MockClient("silent");
  let client = ready;
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => client },
    { sleep: async () => undefined },
  );
  const readiness = () => sessions.currentBinding(workspace)?.localStateReady ?? null;
  expect(readiness()).toBeNull();
  await sessions.run(workspace, async () => undefined);
  expect(readiness()).toBe(true);
  client = unmarked;
  expect(readiness()).toBeNull();
  await sessions.run(workspace, async () => undefined);
  expect(readiness()).toBe(false);
  client = silent;
  await sessions.run(workspace, async () => undefined);
  expect(readiness()).toBe(false);

  // Closing ends it at once, and a reopen sets it only when it finishes.
  client = ready;
  await sessions.run(workspace, async () => undefined);
  expect(readiness()).toBe(true);
  const closing = sessions.closeWorkspaceBinding(workspace);
  expect(readiness()).toBeNull();
  await closing;
  const held = Promise.withResolvers<void>();
  ready.holdOpen = held.promise;
  const reopening = sessions.run(workspace, async () => undefined);
  expect(readiness()).toBeNull();
  held.resolve();
  await reopening;
  expect(readiness()).toBe(true);

  await sessions.closeWorkspaceBinding(workspace);
  ready.failOpen = true;
  await expect(sessions.run(workspace, async () => undefined)).rejects.toThrow("open refused");
  expect(readiness()).toBeNull();
  await sessions.closeAll();
});

class MockClient implements EngineDaemonClient {
  readonly requests: Request[] = [];
  private readonly eventHandlers = new Set<(event: Event) => void>();

  holdOpen: Promise<void> | null = null;
  failOpen = false;

  constructor(
    private readonly handle: string,
    private readonly opened: { localStateReady?: boolean } = {},
  ) {}

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(request);
    if (request.method === "workspace.open") {
      await this.holdOpen;
      if (this.failOpen) throw new Error("open refused");
      return { id: request.id, result: { workspace: this.handle, ...this.opened } };
    }
    if (request.method === "workspace.close") return { id: request.id, result: { closed: true } };
    throw new Error(`Unexpected method: ${request.method}`);
  }

  close(): void {}

  // As the daemon clients do.
  onEvent(handler: (event: Event) => void): () => void {
    const scoped = keepEngineRunScope(handler);
    this.eventHandlers.add(scoped);
    return () => this.eventHandlers.delete(scoped);
  }

  emit(event: Event): void {
    for (const handler of [...this.eventHandlers]) handler(event);
  }

  get eventSubscriberCount(): number {
    return this.eventHandlers.size;
  }
}

function daemonRefusal(
  code: DaemonErrorCode,
  message: string,
  retry: "afterReconnect" | "afterBackoff" | "immediate",
): DaemonRefusalError {
  return new DaemonRefusalError({ code, message, retry }, undefined);
}

describe("EngineWorkspaceSessions", () => {
  it("reopens for a waiting run even when the previous binding fails to close", async () => {
    const workspace = await tempWorkspace();
    const client = new MockClient("reopen");
    const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    const previous = await sessions.run(workspace, async (binding) => binding);
    const failure = transportFailure();
    vi.spyOn(client, "sendRequest").mockRejectedValueOnce(failure);
    const closing = sessions.closeWorkspaceBinding(workspace);
    const waiting = sessions.run(workspace, async (binding) => binding, {
      retryTransportErrors: true,
    });
    await expect(closing).rejects.toBe(failure);
    await expect(waiting).resolves.not.toBe(previous);
    expect(client.requests.map((request) => request.method)).toEqual([
      "workspace.open",
      "workspace.open",
    ]);
    await sessions.closeAll();
  });

  it("waits beyond transport recovery for initial capture without polling", async () => {
    const workspace = await tempWorkspace(),
      client = new MockClient("initial-capture");
    const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    await sessions.run(workspace, async () => undefined);
    vi.useFakeTimers();
    let attempts = 0;
    const refusal = daemonRefusal(
      "OVERLOADED",
      "Workspace is still updating. Try again.",
      "afterBackoff",
    );
    const run = sessions.withRetryBudget(6_000, () =>
      sessions.run(
        workspace,
        async () => {
          if (++attempts === 1) throw refusal;
          return "ready";
        },
        { retryInitialCapture: true },
      ),
    );
    try {
      await vi.advanceTimersByTimeAsync(42_000);
      expect(attempts).toBe(1);
      client.emit({
        seq: 1,
        sessionGeneration: 1,
        name: "capture.initialSettled",
        payload: { workspaceId: workspace.workspaceId },
      });
      await expect(run).resolves.toBe("ready");
      expect(attempts).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
      expect(client.eventSubscriberCount).toBe(0);
    } finally {
      sessions.beginShutdown();
      await run.catch(() => undefined);
      vi.useRealTimers();
      await sessions.closeAll();
    }
  });

  it("waits for initial capture as long as it reports progress, and no longer", async () => {
    const workspace = await tempWorkspace(),
      client = new MockClient("initial-capture");
    const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    await sessions.run(workspace, async () => undefined);
    vi.useFakeTimers();
    const refusal = daemonRefusal(
      "OVERLOADED",
      "Workspace is still updating. Try again.",
      "afterBackoff",
    );
    const operation = vi.fn(async () => {
      throw refusal;
    });
    let ended: unknown;
    const run = sessions
      .withRetryBudget(6_000, () =>
        sessions.run(workspace, operation, { retryInitialCapture: true }),
      )
      .catch((error: unknown) => {
        ended = error;
      });
    try {
      for (let seq = 1; seq <= 5; seq += 1) {
        await vi.advanceTimersByTimeAsync(100_000);
        client.emit({
          seq,
          sessionGeneration: 1,
          name: "capture.importProgress",
          payload: { workspaceId: workspace.workspaceId },
        });
      }
      await vi.advanceTimersByTimeAsync(100_000);
      expect(ended).toBeUndefined();
      expect(operation).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ended).toBe(refusal);
      expect(operation).toHaveBeenCalledTimes(7);
    } finally {
      sessions.beginShutdown();
      await run;
      vi.useRealTimers();
      await sessions.closeAll();
    }
  });

  it.each(["the caller stops", "the workspace closes", "the app quits"])(
    "ends a wait for initial capture when %s",
    async (end) => {
      const workspace = await tempWorkspace();
      const client = new MockClient("initial-capture");
      const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
      const caller = new AbortController();
      const refusal = daemonRefusal(
        "OVERLOADED",
        "Workspace is still updating. Try again.",
        "afterBackoff",
      );
      const operation = vi.fn(async () => {
        throw refusal;
      });
      const run = sessions.withRetryBudget(
        120_000,
        () => sessions.run(workspace, operation, { retryInitialCapture: true }),
        caller.signal,
      );
      const ended = expect(run).rejects.toBe(refusal);
      await vi.waitFor(() => expect(client.eventSubscriberCount).toBe(1));
      if (end === "the caller stops") caller.abort();
      else if (end === "the app quits") sessions.beginShutdown();
      else await sessions.closeWorkspace(workspace.workspaceId);
      await ended;
      expect(operation).toHaveBeenCalledOnce();
      expect(client.eventSubscriberCount).toBe(0);
      await sessions.closeAll();
    },
  );

  it("keeps a committed scene read-only while asset materialization is pending", () => {
    const refusal = daemonRefusal(
      "OVERLOADED",
      "ydoc-artifact-assets-pending: invalid_jobs=0, incomplete_jobs=4",
      "afterBackoff",
    );
    expect(isEngineWorkspaceOpenRefusedError(refusal)).toBe(true);
    expect(
      isEngineWorkspaceOpenRefusedError(
        daemonRefusal("OVERLOADED", "ydoc-artifact-assets-pending", "afterBackoff"),
      ),
    ).toBe(true);
    expect(isEngineWorkspaceOpenRefusedError(new Error("ydoc-artifact-assets-pending"))).toBe(
      false,
    );
  });

  it("keeps a canonical scene read-only when linked asset authority is corrupt", () => {
    const refusal = new DaemonRefusalError(
      {
        code: "INTERNAL",
        message: "ydoc-artifact-assets-invalid: invalid_jobs=2, incomplete_jobs=3",
        retry: "no",
      },
      undefined,
    );
    expect(isEngineWorkspaceOpenRefusedError(refusal)).toBe(true);
  });

  it("prepares an ordinary workspace and leaves its engine folder to the daemon", async () => {
    const rootPath = await tempRoot();
    let opened = false;
    const client: EngineDaemonClient = {
      close: () => undefined,
      async sendRequest(request) {
        expect((await lstat(join(rootPath, ".dohc"))).isDirectory()).toBe(true);
        // The daemon creates it, so on a Mac it inherits no ACL entries.
        await expect(lstat(join(rootPath, ".dohc", "engine"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        opened = true;
        return {
          id: request.id,
          result: { workspace: "workspace-handle" },
        };
      },
    };
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });

    await expect(
      sessions.run({ workspaceId: "workspace", rootPath }, async (binding) => binding.workspace),
    ).resolves.toBe("workspace-handle");
    expect(opened).toBe(true);
  });

  it("invalidates but does not replay a mutation after a transport failure", async () => {
    const rootPath = await tempRoot();
    let opens = 0;
    const client: EngineDaemonClient = {
      close: () => undefined,
      async sendRequest(request) {
        opens += 1;
        return {
          id: request.id,
          result: { workspace: `workspace-handle-${opens}` },
        };
      },
    };
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    let mutationAttempts = 0;

    await expect(
      sessions.run({ workspaceId: "workspace", rootPath }, async () => {
        mutationAttempts += 1;
        throw transportFailure();
      }),
    ).rejects.toMatchObject({ code: "transport-error" });
    expect(mutationAttempts).toBe(1);

    await expect(
      sessions.run({ workspaceId: "workspace", rootPath }, async (binding) => binding.workspace),
    ).resolves.toBe("workspace-handle-2");
    expect(opens).toBe(2);
  });

  it.each([".dohc", ".dohc/engine"])(
    "refuses a symlinked %s engine ancestor",
    async (relativeLink) => {
      const rootPath = await tempRoot();
      const outside = await tempRoot();
      const segments = relativeLink.split("/");
      if (segments.length > 1) {
        await mkdir(join(rootPath, segments[0]!));
      }
      await symlink(
        outside,
        join(rootPath, ...segments),
        process.platform === "win32" ? "junction" : "dir",
      );
      let requests = 0;
      const client: EngineDaemonClient = {
        close: () => undefined,
        async sendRequest(request) {
          requests += 1;
          return {
            id: request.id,
            result: { workspace: "workspace-handle" },
          };
        },
      };
      const sessions = new EngineWorkspaceSessions({
        currentClient: () => client,
      });

      await expect(
        sessions.run({ workspaceId: "workspace", rootPath }, async (binding) => binding.workspace),
      ).rejects.toThrow(
        relativeLink === ".dohc"
          ? "dohc could not open this workspace's .dohc folder. A link is at .dohc, which must be a real folder. Remove or rename that link. Then retry."
          : "dohc could not start the engine for this workspace. A link is at .dohc/engine, which must be a real folder. Remove or rename that link. Then retry.",
      );
      expect(requests).toBe(0);
      expect(await readdir(outside)).toEqual([]);
    },
  );

  it("drains active runs and blocks replacement opens until closeWorkspace finishes", async () => {
    const workspace = await tempWorkspace();
    const operationGate = Promise.withResolvers<void>();
    const closeGate = Promise.withResolvers<void>();
    const requests: Request[] = [];
    let openCount = 0;
    const client: EngineDaemonClient = {
      close() {},
      async sendRequest(request) {
        requests.push(request);
        if (request.method === "workspace.open") {
          openCount += 1;
          return {
            id: request.id,
            result: { workspace: `handle-${openCount}` },
          };
        }
        if (request.method === "workspace.close") {
          await closeGate.promise;
          return { id: request.id, result: { closed: true } };
        }
        throw new Error(`Unexpected request: ${request.method}`);
      },
    };
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    const firstOperationStarted = Promise.withResolvers<void>();
    const firstRun = sessions.run(workspace, async () => {
      firstOperationStarted.resolve();
      await operationGate.promise;
      return "first";
    });
    await firstOperationStarted.promise;

    const closing = sessions.closeWorkspace(workspace.workspaceId);
    await Promise.resolve();
    expect(requests.filter((request) => request.method === "workspace.close")).toHaveLength(0);

    operationGate.resolve();
    await expect(firstRun).resolves.toBe("first");
    await vi.waitFor(() => {
      expect(requests.filter((request) => request.method === "workspace.close")).toHaveLength(1);
    });

    const secondOperation = vi.fn(
      async (binding: { workspace: WorkspaceHandle }) => binding.workspace,
    );
    const secondRun = sessions.run(workspace, secondOperation);
    await Promise.resolve();
    expect(openCount).toBe(1);
    expect(secondOperation).not.toHaveBeenCalled();

    closeGate.resolve();
    await closing;
    await expect(secondRun).resolves.toBe("handle-2");
    expect(secondOperation).toHaveBeenCalledOnce();
  });

  it("isolates engine policy between attachments that reuse one workspace id", async () => {
    const base = await tempWorkspace("workspace-policy-attachments");
    const workspaceA = { ...base, attachmentId: Symbol("attachment-a") };
    const workspaceB = { ...base, attachmentId: Symbol("attachment-b") };
    const authorA = {
      kind: "agent" as const,
      agentId: "agent-a",
      onBehalfOf: "local",
      agentRunId: "run-a",
    };
    const authorB = {
      kind: "agent" as const,
      agentId: "agent-b",
      onBehalfOf: "local",
      agentRunId: "run-b",
    };
    const client = new MockClient("policy-handle");
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    sessions.rememberCaptureAuthor(workspaceA, authorA);
    sessions.rememberCaptureAuthor(workspaceB, authorB);
    sessions.rememberShareMount({ ...workspaceA, shareMount: true });
    sessions.beginRebuild(workspaceA);

    await expect(sessions.run(workspaceA, async () => "unexpected")).rejects.toEqual(
      new EngineWorkspaceRebuildingError(base.workspaceId),
    );
    await expect(sessions.run(workspaceB, async () => "attachment-b")).resolves.toBe(
      "attachment-b",
    );
    expect(client.requests.at(-1)?.params).toEqual(
      expect.objectContaining({ captureAuthor: authorB }),
    );
    expect(client.requests.at(-1)?.params).not.toHaveProperty("captureMode");

    await sessions.closeWorkspace(workspaceB);
    sessions.endRebuild(workspaceA);
    await sessions.run(workspaceA, async () => undefined);
    expect(client.requests.at(-1)?.params).toEqual(
      expect.objectContaining({ captureMode: "none" }),
    );
    expect(client.requests.at(-1)?.params).not.toHaveProperty("captureAuthor");
    await sessions.closeAll();
  });

  it("rejects a bare session after an attachment claims the workspace", async () => {
    const workspace = {
      ...(await tempWorkspace()),
      attachmentId: Symbol("attachment"),
    };
    const client = new MockClient("attachment-handle");
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });

    await expect(sessions.run(workspace, async ({ workspace: handle }) => handle)).resolves.toBe(
      "attachment-handle",
    );
    const bareOperation = vi.fn(async () => "bare");
    await expect(
      sessions.run(
        { workspaceId: workspace.workspaceId, rootPath: workspace.rootPath },
        bareOperation,
      ),
    ).rejects.toThrow("different session key");
    await expect(sessions.run(workspace, async ({ workspace: handle }) => handle)).resolves.toBe(
      "attachment-handle",
    );

    expect(bareOperation).not.toHaveBeenCalled();
    expect(client.requests.filter((request) => request.method === "workspace.open")).toHaveLength(
      1,
    );
    expect(client.requests.filter((request) => request.method === "workspace.close")).toHaveLength(
      0,
    );
  });

  it("rejects a changed root presented with the same attachment token", async () => {
    const workspace = {
      ...(await tempWorkspace()),
      attachmentId: Symbol("attachment"),
    };
    const client = new MockClient("exact-handle");
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    await sessions.run(workspace, async () => undefined);

    await expect(
      sessions.run({ ...workspace, rootPath: await tempRoot() }, async () => undefined),
    ).rejects.toThrow(
      "This workspace no longer matches the open session. Open the workspace again.",
    );
    expect(client.requests.filter((request) => request.method === "workspace.open")).toHaveLength(
      1,
    );
  });

  describe("retryDeadlineMs", () => {
    it("stops retrying transport errors once the deadline is spent", async () => {
      const workspace = await tempWorkspace("workspace-deadline");
      const client = new MockClient("handle-deadline");
      // Injected clock: each failed attempt costs 2,500 ms (the shape of a
      // real workspace-open deadline plus overhead). The budget's clock
      // starts at the first failure (t=2,500), so attempts 2 and 3 are inside
      // the 6,000 ms window and the check after attempt 4 is not.
      let nowMs = 0;
      let attempts = 0;
      const sessions = new EngineWorkspaceSessions(
        { currentClient: () => client },
        { now: () => nowMs, sleep: async () => {} },
      );

      const outcome = await sessions
        .withRetryBudget(
          6_000,
          async () =>
            await sessions.run(
              workspace,
              async () => {
                attempts += 1;
                nowMs += 2_500;
                throw transportFailure();
              },
              { retryTransportErrors: true },
            ),
        )
        .catch((error: unknown) => error);

      expect(outcome).toBeInstanceOf(EngineWorkspaceRetryDeadlineError);
      expect(
        attempts,
        "drop the deadline check -> all six attempts run and the rejection is EngineWorkspaceRebindError instead.",
      ).toBe(4);
      const message = (outcome as Error).message;
      expect(message).toContain("withRetryBudget budgetMs limit of 6000ms");
      // The two durations differ by the first attempt, which the budget
      // deliberately does not charge.
      expect(message).toContain("7500ms since the first failure");
      expect(message).toContain("waited 10000ms in total, across 4 failed attempts");
      expect((outcome as Error).cause).toMatchObject({
        code: "transport-error",
      });
    });

    it("lets a settle armed during the open survive quit", async () => {
      const workspace = await tempWorkspace("workspace-settle-after-quit");
      const client = new MockClient("handle-settle-quit");
      const sessions = new EngineWorkspaceSessions({
        currentClient: () => client,
      });

      let settle!: Promise<unknown>;
      await sessions.withRetryBudget(60_000, async () => {
        await sessions.run(workspace, async () => "bound");
        settle = new Promise((resolve, reject) => {
          setTimeout(() => {
            let attempts = 0;
            sessions
              .run(
                workspace,
                async () => {
                  attempts += 1;
                  if (attempts === 1) throw transportFailure();
                  return "settled";
                },
                { retryTransportErrors: true },
              )
              .then(resolve, reject);
          }, 0);
        });
      });
      sessions.beginShutdown();

      await expect(settle).resolves.toBe("settled");
    });
  });

  describe("beginShutdown", () => {
    it("stops waiting on a workspace's first open when quit begins", async () => {
      // Nothing was accepted through a session that never opened, and the
      // daemon finishes the open on its own after the app exits. Waiting on
      // it runs quit past its budget on a busy disk.
      const workspace = await tempWorkspace("workspace-first-open-quit");
      const opened = Promise.withResolvers<Response>();
      const requests: Request[] = [];
      const client: EngineDaemonClient = {
        close: () => undefined,
        async sendRequest(request) {
          requests.push(request);
          if (request.method === "workspace.open") return await opened.promise;
          throw new Error(`Unexpected method: ${request.method}`);
        },
      };
      const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
      const starter = sessions.run(workspace, async () => "unreachable");
      const waiter = sessions.run(workspace, async () => "unreachable");
      await vi.waitFor(() => expect(requests).toHaveLength(1));

      sessions.beginShutdown();
      await expect(starter).rejects.toBeInstanceOf(EngineWorkspaceShuttingDownError);
      await expect(waiter).rejects.toBeInstanceOf(EngineWorkspaceShuttingDownError);
      await sessions.closeWorkspace(workspace);
      await expect(sessions.run(workspace, async () => "unreachable")).rejects.toBeInstanceOf(
        EngineWorkspaceShuttingDownError,
      );
      expect(
        requests.map((request) => request.method),
        "a fresh session at quit must not start another open",
      ).toEqual(["workspace.open"]);

      opened.resolve({ id: requests[0]!.id, result: { workspace: "late" } });
      await sessions.closeAll();
      expect(
        requests.map((request) => request.method),
        "the daemon closes an abandoned open itself",
      ).toEqual(["workspace.open"]);
    });

    it("paces a live document's retry at quit, so a relaunching daemon can answer", async () => {
      // A non-region retry keeps its backoff at quit. The daemon it is racing
      // is relaunching, and a burst of immediate attempts all land inside
      // that window: six failures in zero elapsed time, a close that
      // `closeAllEngineYDocSessions` swallows, and `app.exit(0)` discarding an
      // edit that lived only in the canonical Y.Doc. Only waiting is abandoned
      // at quit, and only for work that may be abandoned.
      const workspace = await tempWorkspace("workspace-quit-pacing");
      const client = new MockClient("handle-quit-pacing");
      let nowMs = 0;
      let attempts = 0;
      const sessions = new EngineWorkspaceSessions(
        { currentClient: () => client },
        {
          now: () => nowMs,
          sleep: async (delayMs) => {
            nowMs += delayMs;
          },
        },
      );
      await sessions.run(workspace, async () => undefined);
      sessions.beginShutdown();

      // The daemon is relaunching: it refuses for 100 ms, then answers. Only a
      // retry that waits can see the second answer.
      await expect(
        sessions.run(
          workspace,
          async () => {
            attempts += 1;
            if (nowMs < 100) throw transportFailure();
            return "landed";
          },
          { retryTransportErrors: true },
        ),
      ).resolves.toBe("landed");
      expect(attempts).toBe(2);
    });
  });
});

describe("store busy total budget", () => {
  it("waits through catch-up beyond the old two attempts without surfacing failure", async () => {
    const workspace = await tempWorkspace("busy-catch-up");
    const client = new MockClient("busy-catch-up");
    let now = 0,
      attempts = 0;
    const sessions = new EngineWorkspaceSessions(
      { currentClient: () => client },
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    );
    const result = await sessions.run(workspace, async () => {
      attempts++;
      if (now < 5000) throw daemonRefusal("OVERLOADED", "engine-store-busy", "afterBackoff");
      return "saved";
    });
    expect(result).toBe("saved");
    expect(attempts).toBeGreaterThan(2);
  });
  it("surfaces the original typed refusal when the total budget expires", async () => {
    const workspace = await tempWorkspace("busy-pinned-reader");
    const client = new MockClient("busy-pinned-reader");
    let now = 0;
    const attemptedAt: number[] = [];
    const refusal = daemonRefusal("OVERLOADED", "engine-store-busy", "afterBackoff");
    const sessions = new EngineWorkspaceSessions(
      { currentClient: () => client },
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    );
    await expect(
      sessions.run(workspace, async () => {
        attemptedAt.push(now);
        throw refusal;
      }),
    ).rejects.toBe(refusal);
    expect(now).toBe(10_000);
    expect(attemptedAt.every((at) => at < 10_000)).toBe(true);
  });
});
