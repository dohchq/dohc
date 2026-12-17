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
  WORKSPACE_OPEN_DEADLINE_MS,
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

function deferred<T>() {
  return Promise.withResolvers<T>();
}

it("runs only on an existing current binding and never reconnects", async () => {
  const workspace = await tempWorkspace();
  const first = new MockClient("first");
  const second = new MockClient("second");
  let client = first;
  const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
  const operation = vi.fn(async (binding) => binding.workspace);
  expect(await sessions.runIfOpen(workspace, operation)).toBeNull();
  expect(first.requests).toEqual([]);
  await sessions.run(workspace, async () => undefined);
  expect(await sessions.runIfOpen(workspace, operation)).toBe("first");
  await expect(
    sessions.runIfOpen(workspace, async () => {
      throw transportFailure();
    }),
  ).rejects.toThrow();
  expect(first.requests.filter((request) => request.method === "workspace.open")).toHaveLength(1);
  client = second;
  expect(await sessions.runIfOpen(workspace, operation)).toBeNull();
  expect(second.requests).toEqual([]);
  await sessions.closeAll();
});

it("drains an existing-binding operation before close and refuses new work while closing", async () => {
  const workspace = await tempWorkspace();
  const client = new MockClient("open");
  const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
  await sessions.run(workspace, async () => undefined);
  const pending = deferred<void>();
  const reading = sessions.runIfOpen(workspace, () => pending.promise);
  const closing = sessions.closeWorkspace(workspace);
  expect(await sessions.runIfOpen(workspace, async () => "unexpected")).toBeNull();
  expect(client.requests.map((request) => request.method)).toEqual(["workspace.open"]);
  pending.resolve();
  await reading;
  await closing;
  expect(client.requests.map((request) => request.method)).toEqual([
    "workspace.open",
    "workspace.close",
  ]);
  expect(await sessions.runIfOpen(workspace, async () => "unexpected")).toBeNull();
  await sessions.closeAll();
});

it("waits through a close that waits for a run, except inside that run", async () => {
  const workspace = await tempWorkspace();
  const client = new MockClient("held", { localStateReady: true });
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => client },
    {
      sleep: async () => undefined,
      workspaceOpenDeadlineMs: 60_000,
    },
  );
  await sessions.run(workspace, async () => undefined);
  const waits = () => sessions.openInProgress(workspace) !== null;
  const inRun = deferred<void>(),
    resume = deferred<void>();
  const inHandler = deferred<boolean>(),
    inTimer = deferred<{ closing: boolean; waits: boolean }>();
  let outsideHandler: boolean | undefined;
  client.onEvent(() => {
    outsideHandler = waits();
  });
  const running = sessions.run(workspace, async (binding) => {
    binding.client.onEvent?.(() => inHandler.resolve(waits()));
    // Fires after the close below starts, which the test starts before
    // any timer can run.
    setTimeout(
      () =>
        inTimer.resolve({ closing: sessions.currentBinding(workspace) === null, waits: waits() }),
      0,
    );
    inRun.resolve();
    await resume.promise;
    return waits();
  });
  await inRun.promise;
  const closing = sessions.closeWorkspaceBinding(workspace);
  const outside = sessions.openInProgress(workspace);
  expect(outside).not.toBeNull();
  let over = false;
  void outside!.then(() => {
    over = true;
  });
  client.emit({ seq: 1, sessionGeneration: 1, name: "workspace.filesChanged", payload: null });
  expect(await inHandler.promise).toBe(false);
  expect(outsideHandler).toBe(true);
  expect(await inTimer.promise).toEqual({ closing: true, waits: false });
  resume.resolve();
  expect(await running).toBe(false);
  await closing;
  expect(over).toBe(false);
  await sessions.run(workspace, async () => undefined);
  await outside;
  expect(sessions.currentBinding(workspace)?.localStateReady).toBe(true);
  await sessions.closeAll();
});

it("ends the wait for an open under way when its preparation outlasts the open deadline", async () => {
  const workspace = await tempWorkspace();
  const client = new MockClient("stalled", { localStateReady: true });
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => client },
    { sleep: async () => undefined, workspaceOpenDeadlineMs: 50 },
  );
  // The workspace's own preparation, which runs before the daemon deadline starts.
  vi.spyOn(
    sessions as unknown as { prepareWorkspace(rootPath: string): Promise<void> },
    "prepareWorkspace",
  ).mockReturnValue(new Promise<void>(() => {}));
  vi.useFakeTimers();
  try {
    void sessions.run(workspace, async () => undefined).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const waited = sessions.openInProgress(workspace);
    expect(waited).not.toBeNull();
    let over = false;
    void waited!.then(() => {
      over = true;
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toBe(true);
    expect(sessions.currentBinding(workspace)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("counts a close that keeps the workspace as an open under way until its reopen", async () => {
  const workspace = await tempWorkspace();
  const client = new MockClient("rebind", { localStateReady: true });
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => client },
    {
      sleep: async () => undefined,
      workspaceOpenDeadlineMs: 60_000,
    },
  );
  await sessions.run(workspace, async () => undefined);
  // As the sync client rebinds: it closes the binding, then runs at once.
  const closing = sessions.closeWorkspaceBinding(workspace);
  const waited = sessions.openInProgress(workspace);
  expect(waited).not.toBeNull();
  let over = false;
  void waited!.then(() => {
    over = true;
  });
  await closing;
  const held = deferred<void>();
  client.holdOpen = held.promise;
  const reopening = sessions.run(workspace, async () => undefined);
  await vi.waitFor(() =>
    expect(client.requests.filter((request) => request.method === "workspace.open")).toHaveLength(
      2,
    ),
  );
  expect(over).toBe(false);
  held.resolve();
  await waited;
  expect(sessions.currentBinding(workspace)?.localStateReady).toBe(true);
  await reopening;
  await sessions.closeAll();
});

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
  const running = deferred<void>();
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

it("removes the workspace on a close for good when the close it waited for fails", async () => {
  const workspace = await tempWorkspace();
  const client = new MockClient("retire-after-failed-close", { localStateReady: true });
  const sessions = new EngineWorkspaceSessions(
    { currentClient: () => client },
    {
      sleep: async () => undefined,
      workspaceOpenDeadlineMs: 60_000,
    },
  );
  await sessions.run(workspace, async () => undefined);
  const held = deferred<void>();
  client.holdClose = held.promise;
  const closing = sessions.closeWorkspaceBinding(workspace);
  const retiring = sessions.closeWorkspace(workspace);
  held.reject(new Error("close failed"));
  await expect(closing).rejects.toThrow("close failed");
  await retiring;
  client.holdClose = null;
  await sessions.run(workspace, async () => undefined);
  expect(sessions.currentBinding(workspace)?.localStateReady).toBe(true);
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
  const held = deferred<void>();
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
  holdClose: Promise<void> | null = null;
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
    if (request.method === "workspace.close") {
      await this.holdClose;
      return { id: request.id, result: { closed: true } };
    }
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
  it("preserves recovery already spent across a healthy capture wait and subsequent region calls", async () => {
    const workspace = await tempWorkspace(),
      client = new MockClient("capture-budget");
    let now = 0;
    const sessions = new EngineWorkspaceSessions(
      { currentClient: () => client },
      { now: () => now },
    );
    const failure = new Error("Earlier recovery failure.");
    const refusal = daemonRefusal(
      "OVERLOADED",
      "Workspace is still updating. Try again.",
      "afterBackoff",
    );
    await sessions.run(workspace, async () => undefined);
    vi.useFakeTimers();
    try {
      const run = sessions.withRetryBudget(1_000, async () => {
        now = 100;
        await sessions
          .run(workspace, async () => {
            throw failure;
          })
          .catch(() => {});
        now = 300;
        let attempts = 0;
        await sessions.run(
          workspace,
          async () => {
            if (++attempts === 1) throw refusal;
          },
          { retryInitialCapture: true },
        );
        now = 100_999;
        await sessions.run(workspace, async () => "still inside recovery budget");
        now = 101_100;
        await sessions.run(workspace, async () => "must not start");
      });
      const rejected = expect(run).rejects.toMatchObject({
        name: "EngineWorkspaceRetryDeadlineError",
        measuredMs: 1_000,
        totalWaitedMs: 101_100,
        failedAttempts: 1,
        cause: failure,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      now = 100_300;
      client.emit({
        seq: 1,
        sessionGeneration: 1,
        name: "capture.initialSettled",
        payload: { workspaceId: workspace.workspaceId },
      });
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
      expect(client.eventSubscriberCount).toBe(0);
    } finally {
      vi.useRealTimers();
      await sessions.closeAll();
    }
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

  it("does not replay an operation for initial capture without safe admission", async () => {
    for (const scenario of [
      "no opt-in",
      "no budget",
      "deadline",
      "terminal",
      "other overload",
    ] as const) {
      const workspace = await tempWorkspace();
      const client = new MockClient("initial-capture");
      const sleep = vi.fn(async () => undefined);
      const sessions = new EngineWorkspaceSessions({ currentClient: () => client }, { sleep });
      const refusal = new DaemonRefusalError(
        {
          code: scenario === "deadline" ? "DEADLINE_EXCEEDED" : "OVERLOADED",
          message:
            scenario === "other overload"
              ? "Engine queue is full."
              : "Workspace is still updating. Try again.",
          retry: scenario === "terminal" ? "no" : "afterBackoff",
        },
        undefined,
      );
      const operation = vi.fn(async () => {
        throw refusal;
      });
      const run = () =>
        sessions.run(workspace, operation, {
          retryTransportErrors: true,
          retryInitialCapture: scenario !== "no opt-in",
        });
      try {
        await expect(
          scenario === "no budget" ? run() : sessions.withRetryBudget(6_000, run),
        ).rejects.toBe(refusal);
        expect(operation).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
        expect(client.eventSubscriberCount).toBe(0);
      } finally {
        await sessions.closeAll();
      }
    }
  });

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
    const operationGate = deferred<void>();
    const closeGate = deferred<void>();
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
    const firstOperationStarted = deferred<void>();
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

  it("does not let a workspace-id close discover a token-bound attachment", async () => {
    const workspace = {
      ...(await tempWorkspace()),
      attachmentId: Symbol("attachment"),
    };
    const client = new MockClient("exact-handle");
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });

    await expect(sessions.run(workspace, async ({ workspace: handle }) => handle)).resolves.toBe(
      "exact-handle",
    );
    await sessions.closeWorkspace(workspace.workspaceId);
    await expect(sessions.run(workspace, async ({ workspace: handle }) => handle)).resolves.toBe(
      "exact-handle",
    );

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

  it("makes closeAll terminal so teardown cannot be repopulated", async () => {
    const workspace = await tempWorkspace();
    const closeGate = deferred<void>();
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
    await sessions.run(workspace, async () => undefined);

    const closing = sessions.closeAll();
    await vi.waitFor(() => {
      expect(requests.filter((request) => request.method === "workspace.close")).toHaveLength(1);
    });
    const lateRun = sessions.run(workspace, async () => "unexpected");
    closeGate.resolve();
    await closing;

    await expect(lateRun).rejects.toThrow("Rust engine workspace sessions are closed.");
    expect(openCount).toBe(1);
  });

  it("refuses one workspace while its store is rebuilding", async () => {
    const workspace = {
      ...(await tempWorkspace()),
      attachmentId: Symbol("rebuild-workspace"),
    };
    const otherWorkspace = await tempWorkspace("other-workspace");
    const requests: Request[] = [];
    const client: EngineDaemonClient = {
      close() {},
      async sendRequest(request) {
        requests.push(request);
        if (request.method === "workspace.open") {
          return {
            id: request.id,
            result: { workspace: "handle-1" },
          };
        }
        throw new Error(`Unexpected request: ${request.method}`);
      },
    };
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    await sessions.run(workspace, async () => undefined);
    const operation = vi.fn(async () => "unexpected");

    sessions.beginRebuild(workspace);
    try {
      await expect(sessions.run(workspace, operation)).rejects.toEqual(
        new EngineWorkspaceRebuildingError(workspace.workspaceId),
      );
      expect(operation).not.toHaveBeenCalled();
      expect(requests).toHaveLength(1);
      await expect(sessions.run(otherWorkspace, async () => "other-opened")).resolves.toBe(
        "other-opened",
      );
      expect(requests).toHaveLength(2);
    } finally {
      sessions.endRebuild(workspace);
    }

    await expect(sessions.run(workspace, async () => "opened")).resolves.toBe("opened");
    expect(requests).toHaveLength(2);
  });

  it("bounds every workspace open with a daemon deadline", async () => {
    const workspace = await tempWorkspace();
    const requests: Request[] = [];
    const client: EngineDaemonClient = {
      close() {},
      async sendRequest(request) {
        requests.push(request);
        if (request.method === "workspace.open") {
          return { id: request.id, result: { workspace: "handle-1" } };
        }
        throw new Error(`Unexpected request: ${request.method}`);
      },
    };
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });

    await sessions.run(workspace, async () => undefined);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.deadlineMs).toBe(WORKSPACE_OPEN_DEADLINE_MS);
    // Pinned literally as well as against the constant. Comparing only against
    // the constant lets both sides move together, so a changed default would
    // still pass — and this default IS the product guarantee.
    expect(requests[0]?.deadlineMs).toBe(2_000);
  });

  it("retries an initial workspace open failure before running the operation", async () => {
    const workspace = await tempWorkspace();
    let openAttempts = 0;
    const client: EngineDaemonClient = {
      close() {},
      async sendRequest(request) {
        if (request.method !== "workspace.open") {
          throw new Error(`Unexpected request: ${request.method}`);
        }
        openAttempts += 1;
        if (openAttempts === 1) {
          throw new Error("transient workspace open failure");
        }
        return { id: request.id, result: { workspace: "handle-2" } };
      },
    };
    const sessions = new EngineWorkspaceSessions({
      currentClient: () => client,
    });
    const operation = vi.fn(async () => "opened");

    await expect(sessions.run(workspace, operation)).resolves.toBe("opened");
    expect(openAttempts).toBe(2);
    expect(operation).toHaveBeenCalledOnce();
  });

  describe("retryDeadlineMs", () => {
    it("never rejects a healthy open, however small the deadline", async () => {
      const workspace = await tempWorkspace("workspace-healthy-deadline");
      const client = new MockClient("handle-healthy");
      const sessions = new EngineWorkspaceSessions({
        currentClient: () => client,
      });

      await expect(
        sessions.withRetryBudget(
          1,
          async () =>
            await sessions.run(workspace, async (binding) => binding.workspace, {
              retryTransportErrors: true,
            }),
        ),
      ).resolves.toBe("handle-healthy");
    });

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

    it("retries any method the daemon refuses with afterBackoff, once, after waiting", async () => {
      // The engine answers `afterBackoff` for a busy store on every method,
      // so the generic wrapper retries it for every method. Without that, a
      // version or chat call reports the kebab-case wire message to the user
      // for a condition that clears by itself.
      //
      // Safe for non-idempotent methods too, which is why it can live in the
      // generic wrapper: a busy store is raised by `BEGIN IMMEDIATE` or by
      // the commit, so nothing was applied and a second attempt cannot
      // duplicate it.
      //
      const workspace = await tempWorkspace("workspace-run-backoff");
      const sleep = vi.fn(async () => undefined);
      const client = new MockClient("handle-run-backoff");
      const sessions = new EngineWorkspaceSessions({ currentClient: () => client }, { sleep });

      let attempts = 0;
      const result = await sessions.run(workspace, async () => {
        attempts += 1;
        if (attempts === 1) {
          throw daemonRefusal("OVERLOADED", "engine-store-busy", "afterBackoff");
        }
        return "landed";
      });

      expect(result).toBe("landed");
      expect(attempts).toBe(2);
      expect(
        sleep,
        "pass only `retryAfterTransport` as `backoff` -> the retry is immediate, which is not what `afterBackoff` asks for.",
      ).toHaveBeenCalled();
    });

    it("does not spend the budget on a slow attempt that was succeeding", async () => {
      // A slow healthy open, such as a large document's lineage resurrection,
      // must not spend the budget while it succeeds and leave the first
      // transport failure after it with no retry. The clock starts at the
      // first failure: what stays bounded is recovery, which is what the
      // constant is derived from.
      const workspace = await tempWorkspace("workspace-slow-but-healthy");
      const client = new MockClient("handle-slow-healthy");
      let nowMs = 0;
      let attempts = 0;
      const sessions = new EngineWorkspaceSessions(
        { currentClient: () => client },
        { now: () => nowMs, sleep: async () => {} },
      );

      const outcome = await sessions.withRetryBudget(
        2_000,
        async () =>
          await sessions.run(
            workspace,
            async () => {
              attempts += 1;
              if (attempts === 1) {
                nowMs += 10_000;
                throw transportFailure();
              }
              return "bound";
            },
            { retryTransportErrors: true },
          ),
      );

      expect(
        outcome,
        "anchor the budget at region entry -> the retry is refused with EngineWorkspaceRetryDeadlineError and the document is downgraded, for an open that was healthy and simply slow.",
      ).toBe("bound");
      expect(attempts).toBe(2);
    });

    it("refuses on time when a stale client never answers its cleanup close", async () => {
      // The doors bound what starts, and nothing may block the region between
      // two of them. When the client churns mid-open the loser's binding is
      // closed, and a `workspace.close` on a client that is connected but
      // unresponsive never answers. Cleanup for a generation nobody will use
      // again does not get to hold the capture chain past its budget or past
      // quit.
      //
      // Under the defect this test does not fail, it hangs: the first cleanup
      // close never settles, so the run never returns and the case becomes the
      // file's timeout.
      const workspace = await tempWorkspace("workspace-stale-close-hangs");
      let nowMs = 5_000;
      let reads = 0;
      let closeStarted = 0;
      const churning = (): EngineDaemonClient => ({
        close: () => undefined,
        async sendRequest(request) {
          if (request.method === "workspace.close") {
            closeStarted += 1;
            return await new Promise<never>(() => {});
          }
          nowMs += 4_000;
          return { id: request.id, result: { workspace: "churning" } };
        },
      });
      const generations = [churning(), churning(), churning(), churning()];
      const sessions = new EngineWorkspaceSessions(
        {
          currentClient: () => {
            const client = generations[Math.min(reads, generations.length - 1)];
            reads += 1;
            return client as EngineDaemonClient;
          },
        },
        { now: () => nowMs, sleep: async () => {} },
      );

      const outcome = await sessions
        .withRetryBudget(
          2_000,
          async () =>
            await sessions.run(workspace, async () => "unreachable", {
              retryTransportErrors: true,
            }),
        )
        .catch((error: unknown) => error);

      expect(
        outcome,
        "await the cleanup close -> this never resolves and the region is held by a daemon request nothing bounds.",
      ).toBeInstanceOf(EngineWorkspaceRetryDeadlineError);
      // The cleanup was still issued — it is best-effort, not skipped.
      expect(closeStarted).toBeGreaterThan(0);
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
    // Quit ends retry waiting for a bounded region, and only for one. Every
    // test below therefore runs its ladder inside `withRetryBudget`, because
    // that is what marks work as abandonable: the document open, which holds
    // no edit. A budget far past anything these ladders can spend, so
    // the only thing that can stop them is the shutdown gate under test.
    //
    // Quit arrives from inside the first failure, because a region is now
    // refused outright if it tries to start after shutdown began (see
    // `refuses a bounded region that tries to START after shutdown began`).
    // That is also the realistic sequence: the ladder is already running when
    // `will-quit` fires.
    //
    // `keeps retrying work outside a bounded region at quit` is the other
    // half of this contract.
    const ABANDONABLE = 60_000;

    it("clears a real bounded backoff timer at shutdown", async () => {
      const workspace = await tempWorkspace(),
        client = new MockClient("shutdown-timer");
      const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
      const failure = transportFailure();
      await sessions.run(workspace, async () => undefined);
      vi.useFakeTimers();
      try {
        const run = sessions.withRetryBudget(ABANDONABLE, () =>
          sessions.run(
            workspace,
            async () => {
              throw failure;
            },
            { retryTransportErrors: true },
          ),
        );
        const rejected = expect(run).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1);
        sessions.beginShutdown();
        await rejected;
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
        await sessions.closeAll();
      }
    });

    it("refuses a bounded region that tries to start after shutdown began", async () => {
      // `shuttingDown` is consulted at region entry as well as on the failure
      // path, because a task that never fails never reaches the failure path.
      // Otherwise a document open still queued on the capture chain when
      // `will-quit` fires would enter the region afterwards, succeed at its
      // first workspace call, and proceed into a `ydoc.open` whose own bound
      // outlasts the 3 s forced-exit timer.
      const workspace = await tempWorkspace("workspace-region-after-quit");
      const client = new MockClient("handle-region-after-quit");
      let ran = 0;
      const sessions = new EngineWorkspaceSessions({
        currentClient: () => client,
      });
      sessions.beginShutdown();

      const outcome = await sessions
        .withRetryBudget(6_000, async () => {
          ran += 1;
          return await sessions.run(workspace, async () => "opened");
        })
        .catch((error: unknown) => error);

      expect(
        outcome,
        "start the task unconditionally -> the region runs, the open succeeds, and the chain is held into the forced-exit timer.",
      ).toBeInstanceOf(EngineWorkspaceShuttingDownError);
      expect(ran).toBe(0);
      // It must keep the document READ-ONLY, never downgrade it to the
      // writable plain editor: main answers both open refusals with
      // `engineMayHoldDocument`.
      expect(isEngineWorkspaceOpenRefusedError(outcome)).toBe(true);
    });

    it("stops waiting on a workspace's first open when quit begins", async () => {
      // Nothing was accepted through a session that never opened, and the
      // daemon finishes the open on its own after the app exits. Waiting on
      // it runs quit past its budget on a busy disk.
      const workspace = await tempWorkspace("workspace-first-open-quit");
      const opened = deferred<Response>();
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

// The engine refuses a live open at once while other live work
// holds its settlement capacity, and says to try again after a backoff.
describe("live settlement capacity", () => {
  const capacityRefusal = () =>
    daemonRefusal("OVERLOADED", "live-settlement-capacity", "afterBackoff");
  // The desktop opens a document inside a bounded region of this size.
  const OPEN_BUDGET_MS = 6_000;

  it("opens live once the capacity clears, on the store-busy schedule", async () => {
    const workspace = await tempWorkspace("live-capacity-clears");
    const client = new MockClient("live-capacity-clears");
    let now = 0,
      attempts = 0;
    const delays: number[] = [];
    const sessions = new EngineWorkspaceSessions(
      { currentClient: () => client },
      {
        now: () => now,
        sleep: async (ms) => {
          delays.push(ms);
          now += ms;
        },
      },
    );
    const opened = await sessions.withRetryBudget(OPEN_BUDGET_MS, () =>
      sessions.run(
        workspace,
        async () => {
          attempts++;
          if (now < 1_500) throw capacityRefusal();
          return "live";
        },
        { retryTransportErrors: true, retryInitialCapture: true },
      ),
    );
    expect(opened).toBe("live");
    expect(attempts).toBe(5);
    expect(delays).toEqual([100, 200, 400, 800]);
  });
});
