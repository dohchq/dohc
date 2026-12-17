import { afterEach, describe, expect, it, vi } from "vitest";
import {
  observeWorkspaceFiles,
  startWorkspaceFileObservation,
  type WorkspaceObservationCallbacks,
} from "./workspaceFileObservation";
import {
  EngineWorkspaceSessions,
  type EngineDaemonLifecycle,
  type FileObservationChanges,
} from "@dohc/workspace-engine-client/daemon";
import type { Event, JsonValue, Request } from "@dohc/workspace-engine-client";
import { deferred } from "../testing/deferred";
import { closeActivityFirst } from "./workspaceActivity";
import { createSuiteTestScratchSync } from "./testTemp";

const answer = (
  revision: number,
  extra: Partial<FileObservationChanges> = {},
): FileObservationChanges => ({
  cursor: { generation: "first", revision },
  ready: true,
  resync: false,
  facts: [],
  foldersChanged: false,
  ...extra,
});
function fixture(read: Parameters<typeof observeWorkspaceFiles>[0]["read"]) {
  let wake = () => {};
  let capture = () => {};
  const callbacks: WorkspaceObservationCallbacks = {
    facts: vi.fn(),
    foldersChanged: vi.fn(),
    resync: vi.fn(async () => {}),
    captured: vi.fn(),
    pulled: vi.fn(),
    degraded: vi.fn(),
  };
  const onError = vi.fn();
  const handle = observeWorkspaceFiles({
    read,
    callbacks,
    onError,
    subscribe(w, c) {
      wake = w;
      capture = c;
      return vi.fn();
    },
  });
  return { handle, callbacks, onError, wake: () => wake(), capture: () => capture() };
}
afterEach(() => vi.useRealTimers());

describe("workspace file observation", () => {
  it("tells its consumer when only folders changed", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(answer(1))
      .mockResolvedValue(answer(2, { foldersChanged: true }));
    const f = fixture(read);
    await f.handle.ready;
    f.wake();
    await vi.waitFor(() => expect(f.callbacks.foldersChanged).toHaveBeenCalledOnce());
    expect(f.callbacks.facts).not.toHaveBeenCalled();
  });

  it("retries failed reads with backoff and stops retrying after success", async () => {
    vi.useFakeTimers();
    const read = vi
      .fn()
      .mockResolvedValueOnce(answer(1))
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockRejectedValueOnce(new Error("still unavailable"))
      .mockResolvedValue(
        answer(9, { resync: true, facts: [{ path: "fresh.md", kind: "appeared" }] }),
      );
    const f = fixture(read);
    await f.handle.ready;
    f.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.callbacks.degraded).not.toHaveBeenCalledWith("read-failed");
    expect(read).toHaveBeenCalledTimes(2);
    f.wake();
    await vi.advanceTimersByTimeAsync(249);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.callbacks.resync).toHaveBeenCalledOnce();
    expect(f.callbacks.facts).toHaveBeenCalledWith([{ path: "fresh.md", kind: "appeared" }]);
    expect(read.mock.calls[1]?.[0]).toEqual({ generation: "first", revision: 1 });
    expect(f.callbacks.degraded).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(4);
    await f.handle.stop();
  });

  it("routes pulled paths without draining and deduplicates already observed paths", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(answer(1))
      .mockResolvedValueOnce(
        answer(2, {
          facts: [{ path: "a.md", kind: "changed" }],
        }),
      )
      .mockResolvedValue(answer(3));
    const f = fixture(read);
    await f.handle.ready;
    f.handle.pullStarting();
    f.wake();
    await vi.waitFor(() =>
      expect(f.callbacks.facts).toHaveBeenCalledWith([{ path: "a.md", kind: "changed" }]),
    );
    await f.handle.pulledPaths(["a.md", "b.md"]);
    expect(f.callbacks.pulled).toHaveBeenCalledExactlyOnceWith(["b.md"]);
    expect(read).toHaveBeenCalledTimes(2);
    f.handle.pullFinished();
    f.handle.pullStarting();
    read.mockResolvedValueOnce(answer(4, { facts: [{ path: "c.md", kind: "appeared" }] }));
    await f.handle.pulledPaths(["c.md"]);
    expect(f.callbacks.pulled).toHaveBeenLastCalledWith(["c.md"]);
    f.wake();
    await vi.waitFor(() =>
      expect(f.callbacks.facts).toHaveBeenCalledWith([{ path: "c.md", kind: "appeared" }]),
    );
    f.handle.pullFinished();
    await f.handle.stop();
  });

  it("reports a failed drain and never advances its cursor on that failure", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(answer(1))
      .mockRejectedValue(new Error("drain unavailable"));
    const f = fixture(read);
    await f.handle.ready;
    await expect(f.handle.stop()).rejects.toThrow("drain unavailable");
    expect(read.mock.calls[1]).toEqual([{ generation: "first", revision: 1 }, true]);
    expect(f.onError).toHaveBeenCalledOnce();
  });

  it("reports only persistent read failures and lets Try again bypass the backoff", async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValue(new Error("read failed"));
    const f = fixture(read);
    await vi.advanceTimersByTimeAsync(0);
    await f.handle.ready;
    await vi.advanceTimersByTimeAsync(7_749);
    expect(f.callbacks.degraded).not.toHaveBeenCalledWith("read-failed");
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(6);
    expect(f.callbacks.degraded).toHaveBeenLastCalledWith("read-failed");
    const retry = f.handle.retry();
    await expect(retry).rejects.toThrow("read failed");
    expect(read).toHaveBeenCalledTimes(7);
    read.mockResolvedValue(answer(1));
    await f.handle.retry();
    expect(read).toHaveBeenCalledTimes(8);
    expect(f.callbacks.degraded).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(8);
    await f.handle.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["read", "drain"])(
    "bounds stop while a %s never answers and ignores its late facts",
    async (blocked) => {
      vi.useFakeTimers();
      const pending = deferred<FileObservationChanges>();
      const read = vi.fn().mockResolvedValue(answer(3));
      if (blocked === "read") read.mockReturnValueOnce(pending.promise);
      else read.mockResolvedValueOnce(answer(1)).mockReturnValueOnce(pending.promise);
      const f = fixture(read);
      await vi.advanceTimersByTimeAsync(0);
      const stopped = f.handle.stop();
      expect(f.handle.stop()).toBe(stopped);
      const result = vi.fn();
      void stopped.then(
        () => result("resolved"),
        (error) => result(error.message),
      );
      await vi.advanceTimersByTimeAsync(4_999);
      expect(result).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toHaveBeenCalledExactlyOnceWith(
        "File observation drain timed out after 5000ms",
      );
      pending.resolve(answer(2, { facts: [{ path: "late.md", kind: "changed" }] }));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.callbacks.facts).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(blocked === "read" ? 1 : 2);
      expect(f.onError).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("subscribes to workspace events, forwards truncated capture broadly, and unsubscribes", async () => {
    const eventHandlers = new Set<(event: Event) => void>();
    const clientHandlers = new Set<() => void>();
    const daemon: Pick<EngineDaemonLifecycle, "onEvent" | "onClientChanged"> = {
      onEvent(handler) {
        eventHandlers.add(handler);
        return () => {
          eventHandlers.delete(handler);
        };
      },
      onClientChanged(handler) {
        clientHandlers.add(handler);
        return () => {
          clientHandlers.delete(handler);
        };
      },
    };
    const emit = (name: string, payload: Event["payload"]) => {
      for (const handler of eventHandlers) handler({ seq: 1, sessionGeneration: 1, name, payload });
    };
    const sendRequest = vi.fn(async (request: { id: number }) => ({
      id: request.id,
      result: answer(1),
    }));
    const sessions = {
      run: async (_workspace: unknown, run: (binding: unknown) => Promise<unknown>) =>
        run({ client: { sendRequest }, workspace: "binding" }),
      assertCurrentBinding: vi.fn(),
    } as unknown as EngineWorkspaceSessions;
    const callbacks: WorkspaceObservationCallbacks = {
      facts: vi.fn(),
      foldersChanged: vi.fn(),
      resync: vi.fn(async () => {}),
      captured: vi.fn(),
      pulled: vi.fn(),
      degraded: vi.fn(),
    };
    const handle = startWorkspaceFileObservation(
      {
        workspaceId: "a",
        rootPath: "/a",
        attachmentId: Symbol(),
        kind: "personal",
        mode: "local-first",
      },
      sessions,
      daemon,
      callbacks,
    );
    await handle.ready;
    emit("capture.momentRecorded", {
      workspaceId: "a",
      paths: ["note.md"],
      appliedCount: 1,
      notOwnedCount: 0,
    });
    expect(callbacks.captured).toHaveBeenCalledExactlyOnceWith(["note.md"]);
    emit("capture.momentRecorded", {
      workspaceId: "b",
      paths: ["other.md"],
      appliedCount: 1,
      notOwnedCount: 0,
    });
    expect(callbacks.captured).toHaveBeenCalledOnce();
    emit("capture.momentRecorded", {
      workspaceId: "a",
      paths: ["note.md"],
      appliedCount: 2,
      notOwnedCount: 0,
    });
    expect(callbacks.captured).toHaveBeenLastCalledWith(undefined);
    emit("workspace.filesChanged", { workspaceId: "b", cursor: answer(1).cursor });
    expect(sendRequest).toHaveBeenCalledOnce();
    emit("workspace.filesChanged", { workspaceId: "a", cursor: answer(1).cursor });
    await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledTimes(2));
    for (const handler of clientHandlers) handler();
    await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledTimes(3));
    await handle.stop();
    expect(eventHandlers.size).toBe(0);
    expect(clientHandlers.size).toBe(0);
  });

  it("drains the file feed through the engine session before the stores close it", async () => {
    const workspace = {
      workspaceId: "forget",
      rootPath: createSuiteTestScratchSync("dohc-file-feed-"),
      attachmentId: Symbol(),
      kind: "personal" as const,
      mode: "local-first" as const,
    };
    const methods: string[] = [];
    const client = {
      close: () => undefined,
      async sendRequest(request: Request) {
        methods.push(request.method);
        const result: JsonValue =
          request.method === "workspace.open"
            ? { workspace: `handle-${methods.length}` }
            : request.method === "workspace.close"
              ? { closed: true }
              : {
                  cursor: { generation: "first", revision: 1 },
                  ready: true,
                  resync: false,
                  facts: [],
                  foldersChanged: false,
                };
        return { id: request.id, result };
      },
    };
    const sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    const daemon = { onEvent: () => () => {}, onClientChanged: () => () => {} };
    const handle = startWorkspaceFileObservation(workspace, sessions, daemon, {
      facts: vi.fn(),
      foldersChanged: vi.fn(),
      resync: vi.fn(async () => {}),
      captured: vi.fn(),
      pulled: vi.fn(),
      degraded: vi.fn(),
    });
    await handle.ready;
    // The linked chat store and the agent dispatch store each close the session.
    await closeActivityFirst(
      () => handle.stop(),
      () => [sessions.closeWorkspace(workspace), sessions.closeWorkspace(workspace)],
    );
    expect(methods).toEqual([
      "workspace.open",
      "files.changesSince",
      "files.drain",
      "workspace.close",
    ]);
    await sessions.closeAll();
  });

  it("marks observation unhealthy immediately on the first failed read before degraded fires and recovers on retry", async () => {
    vi.useFakeTimers();
    try {
      let fail = false;
      let wake!: () => void;
      const degraded = vi.fn();
      const healthChanged = vi.fn();
      const read = vi.fn(async () => {
        if (fail) throw new Error("transient read failure");
        return answer(1);
      });
      const handle = observeWorkspaceFiles({
        read,
        subscribe(onWake) {
          wake = onWake;
          return () => {};
        },
        callbacks: {
          facts: vi.fn(),
          foldersChanged: vi.fn(),
          resync: vi.fn(async () => {}),
          captured: vi.fn(),
          pulled: vi.fn(),
          degraded,
          healthChanged,
        },
        onError: vi.fn(),
      });
      expect(handle.isHealthy?.()).toBe(false);
      await handle.ready;
      expect(handle.isHealthy?.()).toBe(true);
      expect(healthChanged).toHaveBeenLastCalledWith(true, false);

      // Very first failed read flips health immediately, long before the delayed degraded warning.
      fail = true;
      wake();
      await vi.waitFor(() => expect(handle.isHealthy?.()).toBe(false));
      expect(healthChanged).toHaveBeenLastCalledWith(false, true);
      expect(degraded).not.toHaveBeenCalledWith("read-failed");

      // Successful retry restores health.
      fail = false;
      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => expect(handle.isHealthy?.()).toBe(true));
      expect(healthChanged).toHaveBeenLastCalledWith(true, false);
      await handle.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
