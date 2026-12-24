import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppLifecycle } from "./appLifecycle";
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
  it("opens the paths a launch names, not the scripts Electron preloads", async () => {
    const at = (path: string) => resolve("/checkout", path);
    const opened = (f: ReturnType<typeof fixture>) =>
      vi.mocked(f.dependencies.workspaces.openPath).mock.calls.map(([path]) => path);
    for (const entry of [at("apps/desktop/dist/main/main.js"), "dist/main/main.js", "."]) {
      const f = fixture((d) => {
        d.runtime.argv = [process.execPath, "-r", at("probe.cjs"), entry, at("plan.md")];
      });
      await boot(f);
      expect(opened(f)).toEqual([at("plan.md")]);
    }

    // Chromium puts its own switch between -r and the script here.
    const f = fixture();
    await boot(f);
    f.app.emit("second-instance", {}, [
      process.execPath,
      "-r",
      `--open-workspace=${at("home")}`,
      "--allow-file-access-from-files",
      at("probe.cjs"),
      at("apps/desktop/dist/main/main.js"),
      at("plan.md"),
    ]);
    await vi.waitFor(() => expect(opened(f)).toEqual([at("home"), at("plan.md")]));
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
});
