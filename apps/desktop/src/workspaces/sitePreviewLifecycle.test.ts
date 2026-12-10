import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getPath: () => "/tmp/dohc-test-user-data",
  },
  BrowserWindow: vi.fn(),
  nativeTheme: { shouldUseDarkColors: false },
  screen: {
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1200, height: 800 },
    }),
  },
}));

import { createSitePreviewLifecycle, type SitePreviewExecution } from "./sitePreviewLifecycle";
import { deferred } from "../testing/deferred";
import type { SiteLogEntry, SiteProcessHandle, StaticSitePreview } from "./siteRunner";

function fakeStaticHandle(url: string) {
  const handle: StaticSitePreview = {
    url,
    root: "/workspace/site",
    stop: vi.fn(async () => undefined),
  };
  return handle;
}

function fakeProcessHandle(url: string) {
  let exited = false;
  const logs: SiteLogEntry[] = [];
  const exitListeners = new Set<() => void>();
  const handle: SiteProcessHandle = {
    url,
    command: "test-server",
    args: [],
    cwd: "/workspace/site",
    logs: () => [...logs],
    onExit(listener) {
      if (exited) queueMicrotask(listener);
      else exitListeners.add(listener);
    },
    stop: vi.fn(async () => undefined),
    stillRunning: async () => [],
  };
  return {
    handle,
    appendLog(log: SiteLogEntry) {
      logs.push(log);
    },
    exit() {
      if (exited) return;
      exited = true;
      for (const listener of exitListeners) listener();
      exitListeners.clear();
    },
  };
}

function testLifecycle() {
  const releases = new Map<string, ReturnType<typeof vi.fn>>();
  const allowOrigin = vi.fn((url: string) => {
    const release = vi.fn();
    releases.set(url, release);
    return release;
  });
  return {
    lifecycle: createSitePreviewLifecycle({ allowOrigin }),
    allowOrigin,
    releases,
  };
}

function execution(
  handle: StaticSitePreview | SiteProcessHandle,
  logs: SiteLogEntry[] = [],
): SitePreviewExecution<{ logs: SiteLogEntry[] }> {
  return { handle, result: { logs } };
}

function startHandle(
  lifecycle: ReturnType<typeof createSitePreviewLifecycle>,
  handle: StaticSitePreview | SiteProcessHandle,
  input: {
    senderId?: number;
    workspaceId?: string;
    versionId?: string;
    siteRoot?: string;
  } = {},
) {
  return lifecycle.start({
    senderId: input.senderId ?? 1,
    workspaceId: input.workspaceId ?? "workspace-1",
    versionId: input.versionId ?? "main",
    siteRoot: input.siteRoot ?? "site",
    isCurrent: () => true,
    prepare: async () => async () => execution(handle),
  });
}

describe("site preview lifecycle", () => {
  it("keeps a preview for each version of the same app", async () => {
    const { lifecycle } = testLifecycle();
    const main = fakeStaticHandle("http://127.0.0.1:4173/");
    const feature = fakeStaticHandle("http://127.0.0.1:5173/");
    await startHandle(lifecycle, main);
    await startHandle(lifecycle, feature, { versionId: "feature" });
    expect(main.stop).not.toHaveBeenCalled();
    const site = { workspaceId: "workspace-1", siteRoot: "site" };
    expect(lifecycle.status({ ...site, versionId: "main" }).running).toBe(true);
    expect(lifecycle.status({ ...site, versionId: "feature" }).running).toBe(true);
    expect(lifecycle.status({ ...site, versionId: "other" }).running).toBe(false);
    await lifecycle.stopAll();
  });

  it("registers a pending start before preparation and lets stop cancel it", async () => {
    const { lifecycle } = testLifecycle();
    const current = fakeStaticHandle("http://127.0.0.1:4173/");
    const candidate = fakeStaticHandle("http://127.0.0.1:5173/");
    await startHandle(lifecycle, current);

    let finishPreparation: () => void = () => undefined;
    const preparationGate = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    const execute = vi.fn(async () => execution(candidate));
    const starting = lifecycle
      .start({
        senderId: 7,
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        isCurrent: () => true,
        prepare: async () => {
          await preparationGate;
          return execute;
        },
      })
      .catch((error: unknown) => error as Error);

    const stopping = lifecycle.stop({
      getActiveWorkspaceId: () => "workspace-1",
      workspaceId: "workspace-1",
      versionId: "main",
      siteRoot: "site",
    });
    await stopping;
    expect(current.stop).toHaveBeenCalledTimes(1);

    finishPreparation();
    const startError = await starting;
    expect(startError).toBeInstanceOf(Error);
    expect((startError as Error).message).toMatch(/renderer restarted/i);
    expect(execute).not.toHaveBeenCalled();
    expect(candidate.stop).not.toHaveBeenCalled();
  });

  it("reports one coherent running or exited snapshot", async () => {
    const { lifecycle } = testLifecycle();
    const server = fakeProcessHandle("http://127.0.0.1:4173/");
    await startHandle(lifecycle, server.handle);
    server.appendLog({
      stream: "stderr",
      text: "compiler warning after readiness",
      at: 2,
    });

    expect(
      lifecycle.status({ workspaceId: "workspace-1", versionId: "main", siteRoot: "site" }),
    ).toEqual({
      logs: [
        {
          stream: "stderr",
          text: "compiler warning after readiness",
          at: 2,
        },
      ],
      running: true,
      exited: false,
    });

    server.exit();
    expect(
      lifecycle.status({ workspaceId: "workspace-1", versionId: "main", siteRoot: "site" }),
    ).toEqual({
      logs: [
        {
          stream: "stderr",
          text: "compiler warning after readiness",
          at: 2,
        },
        expect.objectContaining({
          stream: "system",
          text: "Dev server exited unexpectedly.",
        }),
      ],
      running: false,
      exited: true,
    });
    await lifecycle.stopAll();
  });

  it("serializes two starts for the same site", async () => {
    const { lifecycle } = testLifecycle();
    const firstHandle = fakeStaticHandle("http://127.0.0.1:4173/");
    const secondHandle = fakeStaticHandle("http://127.0.0.1:5173/");
    let firstExecutionStarted: () => void = () => undefined;
    const firstStartedGate = new Promise<void>((resolve) => {
      firstExecutionStarted = resolve;
    });
    let finishFirstExecution: () => void = () => undefined;
    const firstExecutionGate = new Promise<void>((resolve) => {
      finishFirstExecution = resolve;
    });
    let secondExecutionStarted: () => void = () => undefined;
    const secondStartedGate = new Promise<void>((resolve) => {
      secondExecutionStarted = resolve;
    });
    let finishSecondExecution: () => void = () => undefined;
    const secondExecutionGate = new Promise<void>((resolve) => {
      finishSecondExecution = resolve;
    });

    const first = lifecycle.start({
      senderId: 1,
      workspaceId: "workspace-1",
      versionId: "main",
      siteRoot: "site",
      isCurrent: () => true,
      prepare: async () => async () => {
        firstExecutionStarted();
        await firstExecutionGate;
        return execution(firstHandle);
      },
    });
    await firstStartedGate;
    const secondExecute = vi.fn(async () => {
      secondExecutionStarted();
      await secondExecutionGate;
      return execution(secondHandle);
    });
    const second = lifecycle.start({
      senderId: 2,
      workspaceId: "workspace-1",
      versionId: "main",
      siteRoot: "site",
      isCurrent: () => true,
      prepare: async () => secondExecute,
    });
    await Promise.resolve();
    expect(secondExecute).not.toHaveBeenCalled();

    finishFirstExecution();
    await first;
    await secondStartedGate;
    expect(firstHandle.stop).toHaveBeenCalledTimes(1);

    finishSecondExecution();
    await second;
    expect(secondHandle.stop).not.toHaveBeenCalled();
    await lifecycle.stopAll();
  });

  it("stops a handle when renderer authority expires without an abort", async () => {
    const { lifecycle } = testLifecycle();
    const candidate = fakeStaticHandle("http://127.0.0.1:4173/");
    let current = true;
    let executionStarted: () => void = () => undefined;
    const startedGate = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    let finishExecution: () => void = () => undefined;
    const executionGate = new Promise<void>((resolve) => {
      finishExecution = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const starting = lifecycle.start({
      senderId: 1,
      workspaceId: "workspace-1",
      versionId: "main",
      siteRoot: "site",
      isCurrent: () => current,
      prepare: async () => async (signal) => {
        observedSignal = signal;
        executionStarted();
        await executionGate;
        return execution(candidate);
      },
    });
    await startedGate;

    current = false;
    finishExecution();

    await expect(starting).rejects.toThrow(/renderer restarted/i);
    expect(observedSignal?.aborted).toBe(false);
    expect(candidate.stop).toHaveBeenCalledTimes(1);
    expect(
      lifecycle.status({ workspaceId: "workspace-1", versionId: "main", siteRoot: "site" }).running,
    ).toBe(false);
    await lifecycle.stopAll();
  });

  it("retains a failed stop and blocks replacement until a retry proves the old preview stopped", async () => {
    const { lifecycle, releases } = testLifecycle();
    const oldPreview = fakeStaticHandle("http://127.0.0.1:4173/");
    const discardedReplacement = fakeStaticHandle("http://127.0.0.1:5173/");
    const replacement = fakeStaticHandle("http://127.0.0.1:6173/");
    oldPreview.stop = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("stop remained ambiguous"))
      .mockResolvedValue(undefined);
    await startHandle(lifecycle, oldPreview);

    const discardedExecute = vi.fn(async () => execution(discardedReplacement));
    await expect(
      lifecycle.start({
        senderId: 2,
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        isCurrent: () => true,
        prepare: async () => discardedExecute,
      }),
    ).rejects.toThrow("stop remained ambiguous");

    expect(discardedExecute).not.toHaveBeenCalled();
    expect(oldPreview.stop).toHaveBeenCalledTimes(1);
    expect(releases.get(oldPreview.url)).toHaveBeenCalledTimes(1);
    expect(
      lifecycle.status({ workspaceId: "workspace-1", versionId: "main", siteRoot: "site" }).running,
    ).toBe(true);

    await startHandle(lifecycle, replacement, { senderId: 3 });

    expect(oldPreview.stop).toHaveBeenCalledTimes(2);
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(
      lifecycle.status({ workspaceId: "workspace-1", versionId: "main", siteRoot: "site" }).running,
    ).toBe(true);
    await lifecycle.stopAll();
  });

  it("stopWorkspace cancels and drains a lane-owning execution", async () => {
    const { lifecycle } = testLifecycle();
    const candidate = fakeStaticHandle("http://127.0.0.1:4173/");
    let executionStarted: () => void = () => undefined;
    const executionStartedGate = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    let finishExecution: () => void = () => undefined;
    const executionGate = new Promise<void>((resolve) => {
      finishExecution = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const starting = lifecycle
      .start({
        senderId: 1,
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        isCurrent: () => true,
        prepare: async () => async (signal) => {
          observedSignal = signal;
          executionStarted();
          await executionGate;
          return execution(candidate);
        },
      })
      .catch((error: unknown) => error as Error);
    await executionStartedGate;

    const stopping = lifecycle.stopWorkspace("workspace-1");
    expect(observedSignal?.aborted).toBe(true);
    finishExecution();

    expect(await starting).toBeInstanceOf(Error);
    await stopping;
    expect(candidate.stop).toHaveBeenCalledTimes(1);
  });

  it("stopAll retires the owner, waits for late handles, and memoizes teardown", async () => {
    const { lifecycle, allowOrigin } = testLifecycle();
    const lateHandle = fakeStaticHandle("http://127.0.0.1:4173/");
    lateHandle.stop = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("stop failed"))
      .mockResolvedValue(undefined);
    let observedSignal: AbortSignal | undefined;
    let executionStarted: () => void = () => undefined;
    const startedGate = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    let finishExecution: () => void = () => undefined;
    const executionGate = new Promise<void>((resolve) => {
      finishExecution = resolve;
    });
    const starting = lifecycle
      .start({
        senderId: 1,
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        isCurrent: () => true,
        prepare: async () => async (signal) => {
          observedSignal = signal;
          executionStarted();
          await executionGate;
          return execution(lateHandle);
        },
      })
      .catch((error: unknown) => error as Error);
    await startedGate;

    const firstStop = lifecycle.stopAll();
    const repeatedStop = lifecycle.stopAll();
    expect(repeatedStop).toBe(firstStop);
    expect(observedSignal?.aborted).toBe(true);

    let stopSettled = false;
    void firstStop.then(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    finishExecution();
    expect(await starting).toBeInstanceOf(Error);
    await expect(firstStop).resolves.toBeUndefined();
    expect(lateHandle.stop).toHaveBeenCalledTimes(2);
    expect(allowOrigin).not.toHaveBeenCalled();

    const prepareAfterRetirement = vi.fn();
    await expect(
      lifecycle.start({
        senderId: 1,
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        isCurrent: () => true,
        prepare: prepareAfterRetirement,
      }),
    ).rejects.toThrow(/renderer restarted/i);
    expect(prepareAfterRetirement).not.toHaveBeenCalled();
  });
});

describe("an app preview shown by more than one surface", () => {
  type Result = { logs: SiteLogEntry[]; mode: string };

  function surfaces() {
    const notifyReplaced = vi.fn();
    const lifecycle = createSitePreviewLifecycle<Result>({
      allowOrigin: () => () => undefined,
      notifyReplaced,
    });
    const handles: StaticSitePreview[] = [];
    let gate: Promise<void> = Promise.resolve();
    let failNext = false;
    let failNextPrepare = false;
    const firstPrepare = deferred();
    const prepare = vi.fn(async (_isCurrent: () => boolean) => {
      firstPrepare.resolve();
      if (failNextPrepare) {
        failNextPrepare = false;
        throw new Error("no build script");
      }
      return async (): Promise<SitePreviewExecution<Result>> => {
        await gate;
        if (failNext) {
          failNext = false;
          throw new Error("build failed");
        }
        const handle = fakeStaticHandle(`http://127.0.0.1:${4200 + handles.length}/`);
        handles.push(handle);
        return { handle, result: { logs: [], mode: "" } };
      };
    });
    const current = new Map<number, boolean>();
    const answer = (
      holderId: string,
      input: { mode?: string; restart?: boolean; senderId?: number } = {},
    ) => {
      const senderId = input.senderId ?? 1;
      current.set(senderId, true);
      return lifecycle.acquire({
        holderId,
        senderId,
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        mode: input.mode ?? "static",
        restart: input.restart ?? false,
        isCurrent: () => current.get(senderId) === true,
        prepare,
      });
    };
    const show = async (...args: Parameters<typeof answer>) => {
      const shown = await answer(...args);
      if ("replaced" in shown) throw new Error("A newer start replaced this one.");
      return shown;
    };
    const hide = (holderId: string) =>
      lifecycle.release({
        getActiveWorkspaceId: () => "workspace-1",
        holderId,
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
      });
    const close = (senderId: number) => {
      current.set(senderId, false);
      lifecycle.cancelSender(senderId);
    };
    return {
      lifecycle,
      handles,
      prepare,
      answer,
      show,
      hide,
      close,
      notifyReplaced,
      hold: (value: Promise<void>) => {
        gate = value;
      },
      failNextStart: () => {
        failNext = true;
      },
      failNextPrepare: () => {
        failNextPrepare = true;
      },
      prepared: () => firstPrepare.promise,
    };
  }

  it.each([
    ["tab", "pin"],
    ["pin", "tab"],
  ])(
    "shares one preview when %s opens before %s, and stops it after both close",
    async (first, second) => {
      const s = surfaces();
      const shown = await s.show(first);
      await expect(s.show(second)).resolves.toEqual(shown);
      expect(s.prepare).toHaveBeenCalledOnce();

      await s.hide(first);
      expect(s.handles[0]!.stop).not.toHaveBeenCalled();
      expect(
        s.lifecycle.status({ workspaceId: "workspace-1", versionId: "main", siteRoot: "site" })
          .running,
      ).toBe(true);
      await s.hide(second);
      expect(s.handles[0]!.stop).toHaveBeenCalledOnce();
      expect(
        s.lifecycle.status({ workspaceId: "workspace-1", versionId: "main", siteRoot: "site" })
          .running,
      ).toBe(false);
      expect(s.notifyReplaced).not.toHaveBeenCalled();
    },
  );

  it("blocks new starts during holdVersionSwitch and aborts the switch if stopping fails", async () => {
    const s = surfaces();
    await s.show("tab", { senderId: 1 });
    const release = deferred();
    const holding = s.lifecycle.holdVersionSwitch("workspace-1", async () => {
      await expect(s.show("pin", { senderId: 2 })).rejects.toThrow(
        "The workspace is switching versions. Try again.",
      );
      await release.promise;
      return "switched";
    });
    await expect.poll(() => vi.mocked(s.handles[0]!.stop).mock.calls.length).toBe(1);
    release.resolve();
    expect(await holding).toBe("switched");

    await s.show("tab", { senderId: 1 });
    const failing = s.handles.at(-1)!;
    vi.mocked(failing.stop).mockRejectedValueOnce(new Error("stop hung"));
    const work = vi.fn(async () => "never");
    await expect(s.lifecycle.holdVersionSwitch("workspace-1", work)).rejects.toThrow("stop hung");
    expect(work).not.toHaveBeenCalled();
    await s.lifecycle.stopAll();
  });
});
