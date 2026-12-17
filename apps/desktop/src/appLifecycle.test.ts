import { registerTypingCheckpoint } from "./workspaces/outageTypingRecovery";
import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppLifecycle, LAUNCH_SETTLED_MS } from "./appLifecycle";
import {
  createAutomationWakeConsumer,
  createAutomationWakeIntents,
  type AutomationWakeIntent,
} from "./automations/automationWakeIntents";
import { createTestScratch } from "./workspaces/testTemp";
import { createRegistryStore } from "./workspaces/registryStore";
import { startupFailureBox } from "./launch/startupFailureBox";
import { createWorkspaceAuthorityOwner } from "./workspaces/workspaceAuthorityOwner";
import { WILL_QUIT_BUDGET_MS } from "./shutdownBudgets";
import { createShareHandoffIntentSlot } from "./shareHandoffIngress";
import { deferred } from "./testing/deferred";

interface Window {
  id: number;
  zoom: number;
}

type Dependencies = Parameters<typeof createAppLifecycle<Window, string, { zoom: number }>>[0];

function event() {
  return { preventDefault: vi.fn() };
}

function fixture(configure?: (dependencies: Dependencies) => void) {
  const log: string[] = [];
  const appReady = deferred();
  const engine = deferred<boolean>();
  const settings = deferred<{ zoom: number }>();
  const settingsRequested = deferred();
  const created = deferred<Window>();
  const loaded = deferred<boolean>();
  const activated = deferred<string>();
  let zoom = 0;
  let current: Window | undefined;
  class App extends EventEmitter {
    lock = true;
    requestSingleInstanceLock = vi.fn(() => this.lock);
    whenReady = vi.fn(() => appReady.promise);
    quit = vi.fn(() => {
      log.push("quit");
    });
    exit = vi.fn();
  }
  const app = new App();
  const slot = createShareHandoffIntentSlot();
  const cli = {
    close: vi.fn(async () => {
      log.push("cli-close");
    }),
  };
  const dependencies: Dependencies = {
    app,
    runtime: { platform: "win32", argv: [process.execPath], execPath: process.execPath },
    handoff: { slot, pendingCodeChanged: vi.fn() },
    connectServer: {
      hold: vi.fn((serverUrl: string) => {
        log.push(`connect-hold:${serverUrl}`);
      }),
      deliver: vi.fn(async () => {
        log.push("connect-deliver");
      }),
    },
    workLinks: {
      open: vi.fn(async (link) => {
        log.push(`work-link:${link.reference}`);
      }),
    },
    windows: {
      create: vi.fn(() => {
        log.push("window");
        current = { id: 1, zoom };
        created.resolve(current);
        return current;
      }),
      whenLoaded: vi.fn(() => {
        log.push("load-listener");
        return loaded.promise;
      }),
      openFailureTarget: (window) => ({
        whenReady: () => loaded.promise,
        isCurrent: () => current === window,
      }),
      current: () => current,
      hasWorkspace: () => current !== undefined,
      hasAny: () => current !== undefined,
      showOrCreate: vi.fn(async () => current ?? { id: 2, zoom }),
      activate: vi.fn((_window, workspace) => {
        log.push(`activate:${workspace}`);
        activated.resolve(workspace);
      }),
    },
    workspaces: {
      openPath: vi.fn(async (path) => {
        log.push(`open:${path}`);
        return path;
      }),
      recordOpenFailure: vi.fn(),
      reportOpenFailure: vi.fn(),
      refreshNativeSurfaces: vi.fn(() => {
        log.push("native");
      }),
    },
    bootstrap: {
      markReady: vi.fn(() => {
        log.push("app-ready");
      }),
      startEngine: vi.fn(() => {
        log.push("engine-start");
        return engine.promise;
      }),
      loadSettings: vi.fn(() => {
        log.push("settings-read");
        settingsRequested.resolve();
        return settings.promise;
      }),
      applySettings: vi.fn((value) => {
        log.push("settings-apply");
        zoom = value.zoom;
      }),
      registerHandlers: vi.fn(() => {
        log.push("handlers");
      }),
      markFirstWindow: vi.fn(() => {
        log.push("first-window");
      }),
      reportFailure: vi.fn(() => {
        log.push("report-failure");
      }),
    },
    services: {
      startCli: vi.fn(async () => {
        log.push("cli-start");
        return cli;
      }),
      reportCliFailure: vi.fn(),
      dispatch: {
        start: vi.fn(() => {
          log.push("dispatch-start");
        }),
        stop: vi.fn(async () => {
          log.push("dispatch-stop");
        }),
      },
      refreshTray: vi.fn(async () => {
        log.push("tray");
        return false;
      }),
      releaseIdleWorkspaces: vi.fn(async () => {
        log.push("release idle");
      }),
      noticeRunningInBackground: vi.fn(async () => {
        log.push("background notice");
      }),
      reportTrayFailure: vi.fn(),
      warmCredentials: vi.fn(async () => {
        log.push("credentials");
      }),
      reconcileCloud: vi.fn(() => {
        log.push("cloud");
      }),
      startUpdates: vi.fn(() => {
        log.push("updates");
      }),
      updateAfterStartupFailure: vi.fn(async () => {
        log.push("update-check");
        return false;
      }),
      updateAfterWindowLoadFailure: vi.fn(async () => {
        log.push("window-update-check");
        return false;
      }),
    },
    launch: {
      finished: vi.fn(() => {
        log.push("launch-finished");
      }),
      settled: vi.fn(() => {
        log.push("launch-settled");
      }),
    },
    beforeQuit: vi.fn(),
    shutdown: {
      budgetMs: 3000,
      deadlineExitCode: 0,
      beginEngineShutdown: vi.fn(() => {
        log.push("begin-shutdown");
      }),
      stopNoticeRefusals: vi.fn(async () => {
        log.push("notice-refusals-stop");
      }),
      stopAutomationWakes: vi.fn(async () => {
        log.push("automation-wakes-stop");
      }),
      stopSearch: vi.fn(async () => {
        log.push("search-stop");
      }),
      stopVisualPreviews: vi.fn(async () => {
        log.push("visual-previews-stop");
      }),
      removeMarkedCopies: vi.fn(async () => {
        log.push("marked-copies-remove");
      }),
      settleYDocs: vi.fn(async () => {
        log.push("ydoc-settle");
      }),
      stopAgentIntegration: vi.fn(async () => {
        log.push("integration-stop");
      }),
      flushReports: vi.fn(async () => {
        log.push("reports-flush");
      }),
      closeWorkspaces: vi.fn(async () => {
        log.push("workspaces-close");
      }),
      disposeDatabase: vi.fn(async () => {
        log.push("database-stop");
      }),
      closeRelay: vi.fn(async () => {
        log.push("relay-close");
      }),
      stopEngine: vi.fn(async () => {
        log.push("engine-stop");
      }),
      reportQuit: vi.fn(),
    },
  };
  configure?.(dependencies);
  const lifecycle = createAppLifecycle(dependencies);
  return {
    app,
    dependencies,
    lifecycle,
    log,
    appReady,
    engine,
    settings,
    settingsRequested,
    created,
    loaded,
    activated,
    slot,
    cli,
  };
}

async function boot(f: ReturnType<typeof fixture>) {
  const ready = f.lifecycle.start();
  f.appReady.resolve();
  f.settings.resolve({ zoom: 1.5 });
  f.engine.resolve(true);
  await ready;
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("desktop bootstrap", () => {
  it("registers IPC and installs the menu before the window, applies stored zoom, and overlaps the daemon handshake", async () => {
    const f = fixture();
    const ready = f.lifecycle.start();
    expect(f.log).toEqual([]);
    f.appReady.resolve();
    await f.settingsRequested.promise;
    expect(f.log).toEqual(["app-ready", "engine-start", "settings-read", "handlers"]);
    f.settings.resolve({ zoom: 1.75 });
    expect(await f.created.promise).toEqual({ id: 1, zoom: 1.75 });
    expect(f.log.slice(-5)).toEqual([
      "settings-apply",
      "native",
      "window",
      "load-listener",
      "first-window",
    ]);
    expect(f.dependencies.services.startCli).not.toHaveBeenCalled();
    expect(f.dependencies.workspaces.openPath).not.toHaveBeenCalled();
    expect(f.dependencies.services.warmCredentials).not.toHaveBeenCalled();
    f.engine.resolve(true);
    await ready;
    expect(f.dependencies.services.startCli).toHaveBeenCalledOnce();
    expect(f.dependencies.services.updateAfterStartupFailure).not.toHaveBeenCalled();
    expect(f.app.quit).not.toHaveBeenCalled();
    expect(f.dependencies.windows.activate).not.toHaveBeenCalled();
  });

  it("opens launch paths before later intents and activates only after the renderer subscribes", async () => {
    const duringOpen = deferred<string | null>();
    const pendingStarted = deferred();
    const lateOpened = deferred();
    const f = fixture((d) => {
      d.runtime.argv.push("--open-workspace", "launch");
      d.workspaces.openPath = vi.fn(async (path, window) => {
        if (path === "pending") {
          pendingStarted.resolve();
          return duringOpen.promise;
        }
        if (path === "late") {
          expect(window).toEqual({ id: 1, zoom: 1.5 });
          lateOpened.resolve();
        }
        return path;
      });
    });
    const ready = f.lifecycle.start();
    f.app.emit("open-file", event(), "pending");
    f.appReady.resolve();
    f.settings.resolve({ zoom: 1.5 });
    f.engine.resolve(true);
    await pendingStarted.promise;
    f.app.emit("open-file", event(), "late");
    duringOpen.resolve("pending");
    await ready;
    expect(f.dependencies.workspaces.openPath).toHaveBeenNthCalledWith(1, "launch", undefined);
    expect(f.dependencies.workspaces.openPath).toHaveBeenNthCalledWith(2, "pending", undefined);
    expect(f.dependencies.windows.activate).not.toHaveBeenCalled();
    f.loaded.resolve(true);
    expect(await f.activated.promise).toBe("pending");
    await lateOpened.promise;
    expect(f.dependencies.workspaces.openPath).toHaveBeenLastCalledWith("late", {
      id: 1,
      zoom: 1.5,
    });
  });

  it("shows the registry guidance when the workspace list is corrupt, then checks for an update", async () => {
    const registryFile = join(
      await createTestScratch("dohc-lifecycle-registry-"),
      "dohc-workspaces.json",
    );
    await writeFile(registryFile, "{ this is not json");
    const boxes: Array<{ title: string; content: string }> = [];
    const f = fixture((d) => {
      d.bootstrap.registerHandlers = () => {
        createRegistryStore(registryFile).list();
      };
      d.bootstrap.reportFailure = vi.fn((error: unknown) => {
        boxes.push(startupFailureBox(error));
        f.log.push("report-failure");
      });
    });
    const ready = f.lifecycle.start();
    f.appReady.resolve();
    await ready;
    expect(boxes).toEqual([
      {
        title: "dohc could not read its workspace list",
        content: expect.stringContaining(`File: ${registryFile}\n`),
      },
    ]);
    expect(f.log.slice(f.log.indexOf("report-failure"))).toEqual([
      "report-failure",
      "updates",
      "update-check",
      "quit",
    ]);
  });

  it("finishes the launch once the app has run 30 s after its first window loaded", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await boot(f);
    f.loaded.resolve(true);
    await vi.advanceTimersByTimeAsync(LAUNCH_SETTLED_MS - 1);
    expect(f.dependencies.launch.finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.dependencies.launch.finished).toHaveBeenCalledOnce();
    expect(f.dependencies.launch.settled).toHaveBeenCalledOnce();
  });

  // Settling starts the engine's startup check, which must not run on the
  // way out: the timer can still fire during quit or after Windows ends the
  // session, neither of which stops the process at once.

  it("flushes outage typing at OS session end without cancelling the end", async () => {
    const f = fixture();
    await boot(f);
    const window = new EventEmitter();
    const flush = vi.fn(() => undefined);
    const unregister = registerTypingCheckpoint(
      "workspace",
      async () => {},
      () => true,
      undefined,
      flush,
    );
    try {
      f.app.emit("browser-window-created", {}, window);
      const preventDefault = vi.fn();
      window.emit("session-end", { preventDefault });
      expect(flush).toHaveBeenCalledOnce();
      expect(preventDefault).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("does not bootstrap or capture handoff intents in a losing process", async () => {
    const f = fixture((d) => {
      d.runtime.argv.push(handoffUrl);
    });
    f.app.lock = false;
    await f.lifecycle.start();
    expect(f.app.quit).toHaveBeenCalledOnce();
    expect(f.dependencies.launch.finished).not.toHaveBeenCalled();
    expect(f.app.whenReady).not.toHaveBeenCalled();
    expect(f.slot.pending()).toBeNull();
    expect(f.app.listenerCount("open-url")).toBe(0);
    expect(f.app.listenerCount("before-quit")).toBe(0);
    expect(f.app.listenerCount("will-quit")).toBe(1);
  });
});

const handoffUrl = `dohc://open/${"a".repeat(43)}?relay=${encodeURIComponent("https://relay.example")}`;
const workLinkUrl = `dohc://l/${"b".repeat(43)}?server=${encodeURIComponent("https://dohc.example")}`;

describe("desktop open intents", () => {
  it("captures cold and pre-ready handoffs without creating another window", async () => {
    const f = fixture((d) => {
      d.runtime.argv.push(handoffUrl);
    });
    const ready = f.lifecycle.start();
    expect(f.slot.pending()?.relayUrl).toBe("https://relay.example");
    const incoming = event();
    f.app.emit("open-url", incoming, handoffUrl);
    expect(incoming.preventDefault).toHaveBeenCalledOnce();
    expect(f.dependencies.windows.showOrCreate).not.toHaveBeenCalled();
    f.appReady.resolve();
    f.settings.resolve({ zoom: 0 });
    f.engine.resolve(true);
    await ready;
    f.app.emit("open-url", event(), handoffUrl);
    expect(f.dependencies.windows.showOrCreate).toHaveBeenCalledOnce();
  });

  it("opens a second instance's work link and ignores a malformed one", async () => {
    const f = fixture();
    await boot(f);
    f.app.emit("second-instance", {}, [
      process.execPath,
      `dohc://l/${"b".repeat(43)}?server=https://dohc.example`,
    ]);
    expect(f.dependencies.workLinks.open).not.toHaveBeenCalled();
    expect(f.dependencies.windows.showOrCreate).not.toHaveBeenCalled();
    f.app.emit("second-instance", {}, [process.execPath, workLinkUrl]);
    expect(f.dependencies.workLinks.open).toHaveBeenCalledOnce();
    expect(f.dependencies.windows.showOrCreate).not.toHaveBeenCalled();
  });
});

describe("desktop shutdown", () => {
  it("settles every producer before closing authorities, then closes database, relay, and daemon", async () => {
    vi.useFakeTimers();
    const gates = {
      notices: deferred(),
      automationWakes: deferred(),
      search: deferred(),
      visualPreviews: deferred(),
      dispatch: deferred(),
      ydoc: deferred(),
      integration: deferred(),
      cli: deferred(),
    };
    const integrationStarted = deferred();
    const cliStarted = deferred();
    const workspacesClosed = deferred();
    const exited = deferred();
    const f = fixture((d) => {
      d.shutdown.stopNoticeRefusals = vi.fn(() => gates.notices.promise);
      d.shutdown.stopAutomationWakes = vi.fn(() => gates.automationWakes.promise);
      d.shutdown.stopSearch = () => gates.search.promise;
      d.shutdown.stopVisualPreviews = () => gates.visualPreviews.promise;
      d.services.dispatch.stop = () => gates.dispatch.promise;
      d.shutdown.settleYDocs = () => gates.ydoc.promise;
      d.shutdown.stopAgentIntegration = () => {
        integrationStarted.resolve();
        return gates.integration.promise;
      };
      d.services.startCli = async () => ({
        close: () => {
          cliStarted.resolve();
          return gates.cli.promise;
        },
      });
      d.shutdown.closeWorkspaces = vi.fn(async () => {
        workspacesClosed.resolve();
      });
    });
    f.app.exit.mockImplementation(() => {
      exited.resolve();
    });
    await boot(f);
    const quit = event();
    f.app.emit("will-quit", quit);
    expect(quit.preventDefault).toHaveBeenCalledOnce();
    expect(f.lifecycle.isQuitting()).toBe(true);
    expect(f.dependencies.shutdown.beginEngineShutdown).toHaveBeenCalledOnce();
    for (const stop of [
      f.dependencies.shutdown.stopNoticeRefusals,
      f.dependencies.shutdown.stopAutomationWakes,
    ]) {
      expect(vi.mocked(stop).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(f.dependencies.shutdown.beginEngineShutdown).mock.invocationCallOrder[0]!,
      );
    }
    expect(f.dependencies.shutdown.closeWorkspaces).not.toHaveBeenCalled();
    await integrationStarted.promise;
    gates.dispatch.resolve();
    await cliStarted.promise;
    gates.search.resolve();
    gates.visualPreviews.resolve();
    gates.integration.resolve();
    gates.cli.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.dependencies.shutdown.closeWorkspaces).not.toHaveBeenCalled();
    expect(f.app.exit).not.toHaveBeenCalled();
    gates.ydoc.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.dependencies.shutdown.closeWorkspaces).not.toHaveBeenCalled();
    gates.notices.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.dependencies.shutdown.closeWorkspaces).not.toHaveBeenCalled();
    gates.automationWakes.resolve();
    await workspacesClosed.promise;
    await exited.promise;
    expect(f.log.slice(-3)).toEqual(["database-stop", "relay-close", "engine-stop"]);
  });

  it("closes a late CLI server after quit and never starts dispatch", async () => {
    vi.useFakeTimers();
    const cliReady = deferred<{ close(): Promise<void> }>();
    const cliClosed = deferred();
    const f = fixture((d) => {
      d.services.startCli = () => cliReady.promise;
    });
    await boot(f);
    f.app.emit("will-quit", event());
    const close = vi.fn(async () => {
      cliClosed.resolve();
    });
    cliReady.resolve({ close });
    await cliClosed.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledOnce();
    expect(f.dependencies.services.dispatch.start).not.toHaveBeenCalled();
    expect(f.app.exit).toHaveBeenCalledWith(0);
  });

  it.each([0, 1] as const)(
    "exits once with deadline status %s without closing a store beneath a held producer",
    async (deadlineExitCode) => {
      vi.useFakeTimers();
      const held = deferred();
      const f = fixture((d) => {
        d.shutdown.budgetMs = WILL_QUIT_BUDGET_MS;
        d.shutdown.deadlineExitCode = deadlineExitCode;
        d.shutdown.settleYDocs = () => held.promise;
      });
      f.app.emit("will-quit", event());
      const repeated = event();
      f.app.emit("will-quit", repeated);
      expect(repeated.preventDefault).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(WILL_QUIT_BUDGET_MS - 1);
      expect(f.app.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.app.exit).toHaveBeenCalledExactlyOnceWith(deadlineExitCode);
      expect(f.dependencies.shutdown.reportQuit).toHaveBeenCalledExactlyOnceWith(
        `[desktop] quit: shutdown ran past its ${WILL_QUIT_BUDGET_MS} ms budget, still running: settleYDocs`,
      );
      expect(f.dependencies.shutdown.closeWorkspaces).not.toHaveBeenCalled();
      held.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.dependencies.shutdown.closeWorkspaces).toHaveBeenCalledOnce();
      expect(f.app.exit).toHaveBeenCalledOnce();
    },
  );

  it("lets an admitted agent wake finish under open workspace authority, and closes it only after that wake", async () => {
    const file = join(await createTestScratch("quit-wakes-"), "automation-wakes.json");
    const intent = (letter: string, claimed: boolean): AutomationWakeIntent => ({
      account: "relay#owner",
      workspaceId: "workspace",
      noticeId: "automation-wake:" + letter.repeat(64),
      claimed,
      wake: {
        automationId: "collection:Tasks#ask",
        name: "Ask",
        depth: 1,
        body: "Check the task.",
      },
    });
    const journal = createAutomationWakeIntents(file);
    await journal.save(intent("a", true));
    await journal.save(intent("b", false));
    const authorities = createWorkspaceAuthorityOwner({
      findWorkspace: (workspaceId) => ({ workspaceId, rootPath: "/workspace" }),
      canonicalizeRoot: (rootPath) => rootPath,
      createState: () => ({}),
    });
    let closing = false;
    const acquisitions: Array<{ step: string; afterClose: boolean }> = [];
    const withAuthority = async (
      step: string,
      work: () => Promise<void> = async () => undefined,
    ) => {
      acquisitions.push({ step, afterClose: closing });
      await authorities.withAuthority("workspace", work);
    };
    const waking = deferred();
    const finishWake = deferred();
    const ready = vi.fn(async (_intent: { noticeId: string }, _needsRunner: boolean) => true);
    const errors: unknown[] = [];
    const consumer = createAutomationWakeConsumer({
      intents: journal,
      pending: async () => [],
      ready,
      enabledIfOpen: async () => true,
      enabled: async () => {
        await withAuthority("read automation");
        return true;
      },
      dismiss: async () => "first",
      wake: async () => {
        await withAuthority("open activity");
        try {
          await withAuthority("write wake", async () => {
            waking.resolve();
            await finishWake.promise;
          });
        } finally {
          await withAuthority("release activity");
        }
      },
      onError: (error) => errors.push(error),
    });
    const exited = deferred<number>();
    const f = fixture((d) => {
      d.shutdown.deadlineExitCode = 1;
      d.shutdown.stopAutomationWakes = () => consumer.stop();
      d.shutdown.closeWorkspaces = vi.fn(async () => {
        closing = true;
        void consumer.resume();
        await authorities.close();
      });
    });
    f.app.exit.mockImplementation((code: number) => {
      exited.resolve(code);
    });
    void consumer.resume();
    await waking.promise;
    f.app.emit("will-quit", event());
    void consumer.resume();
    expect(await journal.list()).toEqual([intent("a", true), intent("b", false)]);
    expect(f.dependencies.shutdown.closeWorkspaces).not.toHaveBeenCalled();
    finishWake.resolve();
    expect(await exited.promise).toBe(0);
    expect(errors).toEqual([]);
    expect(acquisitions).toEqual(
      ["read automation", "open activity", "write wake", "release activity"].map((step) => ({
        step,
        afterClose: false,
      })),
    );
    expect(new Set(ready.mock.calls.map(([admitted]) => admitted.noticeId))).toEqual(
      new Set([intent("a", true).noticeId]),
    );
    expect(await createAutomationWakeIntents(file).list()).toEqual([intent("b", false)]);
  });

  it("removes opened copies at quit and exits only once that finishes, even when it fails", async () => {
    vi.useFakeTimers();
    const removal = deferred();
    const f = fixture((d) => {
      d.shutdown.removeMarkedCopies = vi.fn(() => removal.promise);
    });
    await boot(f);
    f.app.emit("will-quit", event());
    expect(f.dependencies.shutdown.removeMarkedCopies).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.dependencies.shutdown.stopEngine).toHaveBeenCalledOnce();
    expect(f.app.exit).not.toHaveBeenCalled();
    removal.reject(new Error("a copy is still open"));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.app.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("asks only workspace renderers before quit and leaves vetoed producers running", async () => {
    const f = fixture((d) => {
      d.windows.hasWorkspace = () => false;
    });
    await boot(f);
    f.app.emit("before-quit", event());
    expect(f.dependencies.beforeQuit).not.toHaveBeenCalled();
    f.dependencies.windows.hasWorkspace = () => true;
    const quit = event();
    f.app.emit("before-quit", quit);
    expect(f.dependencies.beforeQuit).toHaveBeenCalledWith(quit);
    expect(f.dependencies.shutdown.beginEngineShutdown).not.toHaveBeenCalled();
  });
});
