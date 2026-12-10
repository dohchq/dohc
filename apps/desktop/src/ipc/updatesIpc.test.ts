import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUpdateActions, createUpdateInstall, registerUpdatesIpcHandlers } from "./updatesIpc";
import { updateOperations } from "./bridgeContract";
import { CHANNELS } from "./channels";
import { createExitRounds, createQuitGuard, type ExitRoundMessage } from "../quitGuard";
import {
  startAutoUpdates,
  publicUpdateState,
  type AutoUpdateController,
} from "../updates/electronUpdater";
import { initialUpdateState } from "../updates/updateMachine";
import { deferred } from "../testing/deferred";

class Updater extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  setFeedURL = vi.fn();
  checkForUpdates = vi.fn<() => Promise<unknown>>(async () => undefined);
  downloadUpdate = vi.fn<() => Promise<unknown>>(async () => undefined);
  quitAndInstall = vi.fn<(silent?: boolean, forceRunAfter?: boolean) => void>();
  install = vi.fn<(silent?: boolean, forceRunAfter?: boolean) => boolean>(() => true);
}

type Event = { trusted: boolean };
const CHECK = updateOperations.checkForUpdates.channel;
const DOWNLOAD = updateOperations.downloadUpdate.channel;
const INSTALL = updateOperations.installUpdate.channel;
const channels = [CHANNELS.getUpdateState, CHECK, DOWNLOAD, INSTALL];
const cleanup: Array<() => Promise<void>> = [];

function harness() {
  const handlers = new Map<string, (event: Event, payload?: unknown) => unknown>();
  const pending = new Set<Promise<unknown>>();
  const controllers: AutoUpdateController[] = [];
  const requests: number[] = [];
  const requested = deferred<number>();
  // The single workspace window's standing answer: blocked (hold), clear,
  // or null to answer by hand. Mirrors the old boundary re-check shape.
  let decision: boolean | null = false;
  let controller: AutoUpdateController | null = null;
  const fallback = {
    ...publicUpdateState(initialUpdateState, { currentVersion: "1.2.3", channel: "latest" }),
    canCheck: false,
    canInstall: false,
  };
  const askRenderer = vi.fn();
  const quitGuard = createQuitGuard({ ask: askRenderer, quit: vi.fn(), forceQuit: vi.fn() });
  const participant = { id: 1 };
  const closings: Array<ExitRoundMessage & { to: number }> = [];
  const exitRounds = createExitRounds<typeof participant>({
    participants: () => [participant],
    participantId: (entry) => entry.id,
    send: (entry, message: ExitRoundMessage) => {
      if (message.kind !== "request") {
        closings.push({ ...message, to: entry.id });
        return;
      }
      if (entry.id !== 1) return;
      requests.push(message.roundId);
      requested.resolve(message.roundId);
      if (decision === null) return;
      queueMicrotask(() => exitRounds.answer(1, message.roundId, decision ? "hold" : "clear"));
    },
    confirmProceed: async () => false,
    timeoutMs: 60 * 60_000,
  });
  const currentUpdateState = vi.fn(() => controller?.publicState() ?? fallback);
  const readController = vi.fn(() => controller);
  const approve = vi.spyOn(quitGuard, "approve");
  const revoke = vi.spyOn(quitGuard, "revoke");
  const installUpdate = createUpdateInstall<typeof participant>({
    currentUpdateState,
    exitRounds,
    quitGuard,
    get autoUpdateController() {
      return readController();
    },
  });
  const registerHandler = (
    channel: string,
    handler: (event: Event, payload?: unknown) => unknown,
  ) => {
    if (handlers.has(channel)) throw new Error(`duplicate channel: ${channel}`);
    handlers.set(channel, handler);
  };
  const assertTrustedSender = (event: Event) => {
    if (!event.trusted) throw new Error("untrusted");
  };
  registerUpdatesIpcHandlers<Event, never>({
    registerHandler,
    boundary: {
      handle: registerHandler,
      assertTrustedSender,
      withActiveWorkspace: () => {
        throw new Error("updates never need a workspace");
      },
    },
    assertTrustedSender,
    currentUpdateState,
    actions: createUpdateActions({
      currentUpdateState,
      installUpdate,
      get autoUpdateController() {
        return readController();
      },
    }),
  });
  const invoke = (channel: string, payload?: unknown, trusted = true) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`unregistered channel: ${channel}`);
    const result = handler({ trusted }, payload);
    if (result instanceof Promise) {
      pending.add(result);
      void result.then(
        () => pending.delete(result),
        () => pending.delete(result),
      );
    }
    return result;
  };
  // macOS unless a test asks for Windows, whose Restart quits before it installs.
  const start = async (options: { platform?: NodeJS.Platform } = {}) => {
    const updater = new Updater();
    const quit = vi.fn();
    const quitHandlers: ((exitCode: number) => void)[] = [];
    const started = await startAutoUpdates({
      isPackaged: true,
      env: {},
      currentVersion: "1.2.3",
      startupDelayMs: 60 * 60_000,
      pollIntervalMs: 60 * 60_000,
      importUpdater: async () => ({ autoUpdater: updater }),
      platform: options.platform ?? "darwin",
      quit,
      onQuit: (handler) => {
        quitHandlers.push(handler);
      },
      restartApproved: () => exitRounds.approvedExit() === "update",
    });
    if (!started) throw new Error("packaged updater did not start");
    controllers.push(started);
    controller = started;
    const exit = (exitCode: number) => {
      for (const handler of quitHandlers) handler(exitCode);
    };
    const ready = () => {
      updater.emit("checking-for-update");
      updater.emit("update-available", { version: "1.2.4" });
      started.downloadUpdate();
      updater.emit("update-downloaded", { version: "1.2.4" });
    };
    return { updater, controller: started, quit, exit, ready };
  };
  const canQuit = () => {
    const result = quitGuard.beforeQuit({ preventDefault: vi.fn() });
    if (result === "asked") quitGuard.hold();
    return result === "proceed";
  };
  cleanup.push(async () => {
    for (const id of requests) exitRounds.answer(1, id, "cancel");
    try {
      await Promise.allSettled([...pending]);
    } finally {
      for (const owner of controllers) owner.stop();
      quitGuard.hold();
    }
  });
  const answer = (roundId: number, blocked: boolean) =>
    exitRounds.answer(1, roundId, blocked ? "cancel" : "clear");
  return {
    handlers,
    invoke,
    start,
    fallback,
    currentUpdateState,
    readController,
    quitGuard,
    approve,
    revoke,
    exitRounds,
    answer,
    requests,
    requested,
    canQuit,
    closings,
    setDecision: (value: boolean | null) => {
      decision = value;
    },
    setController: (value: AutoUpdateController | null) => {
      controller = value;
    },
  };
}

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0)) await close();
  } finally {
    vi.restoreAllMocks();
  }
});

describe("registered updater IPC", () => {
  it("rejects untrusted callers before reading state, resolving a controller, or approving quit", async () => {
    const h = harness();
    for (const channel of channels) {
      await expect(Promise.resolve().then(() => h.invoke(channel, null, false))).rejects.toThrow(
        "untrusted",
      );
    }
    expect(h.currentUpdateState).not.toHaveBeenCalled();
    expect(h.readController).not.toHaveBeenCalled();
    expect(h.requests).toEqual([]);
    expect(h.approve).not.toHaveBeenCalled();
  });

  it("waits for the real controller check and retains its in-flight refusal", async () => {
    const h = harness();
    const { updater } = await h.start();
    const reached = deferred(),
      release = deferred();
    updater.checkForUpdates.mockImplementationOnce(async () => {
      updater.emit("checking-for-update");
      reached.resolve();
      await release.promise;
      updater.emit("update-not-available");
    });
    const first = h.invoke(CHECK);
    try {
      await reached.promise;
      await expect(h.invoke(CHECK)).resolves.toMatchObject({
        checked: false,
        state: { status: "checking", canCheck: false },
      });
      expect(updater.checkForUpdates).toHaveBeenCalledOnce();
      release.resolve();
      await expect(first).resolves.toMatchObject({
        checked: true,
        state: { status: "up-to-date" },
      });
    } finally {
      release.resolve();
      await Promise.allSettled([first]);
    }
  });

  it("waits for a fresh recovery answer before approving quit or calling the updater", async () => {
    const h = harness();
    const { updater } = await h.start();
    updater.emit("checking-for-update");
    updater.emit("update-available", { version: "1.2.4" });
    h.invoke(DOWNLOAD, {});
    updater.emit("update-downloaded", { version: "1.2.4" });
    h.setDecision(null);
    updater.quitAndInstall.mockImplementation(() => {
      expect(h.canQuit()).toBe(true);
    });
    const result = h.invoke(INSTALL);
    try {
      const requestId = await h.requested.promise;
      expect(h.approve).not.toHaveBeenCalled();
      expect(updater.quitAndInstall).not.toHaveBeenCalled();
      h.answer(requestId, false);
      await expect(result).resolves.toMatchObject({
        accepted: true,
        state: { status: "ready", version: "1.2.4" },
      });
      expect(updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(false, true);
      expect(h.revoke).not.toHaveBeenCalled();
    } finally {
      for (const id of h.requests) h.answer(id, true);
      await Promise.allSettled([result]);
    }
  });

  it("shares one staging between concurrent install requests", async () => {
    const h = harness();
    const { updater } = await h.start();
    updater.emit("checking-for-update");
    updater.emit("update-available", { version: "1.2.4" });
    h.invoke(DOWNLOAD, {});
    updater.emit("update-downloaded", { version: "1.2.4" });
    h.setDecision(null);
    const first = h.invoke(INSTALL);
    const second = h.invoke(INSTALL);
    const requestId = await h.requested.promise;
    h.answer(requestId, false);
    await expect(first).resolves.toMatchObject({ accepted: true });
    await expect(second).resolves.toMatchObject({ accepted: true });
    expect(updater.quitAndInstall).toHaveBeenCalledOnce();
  });

  it("revokes approval and retracts the round when the real controller refuses an install", async () => {
    const h = harness();
    const { updater, controller, ready } = await h.start();
    ready();
    vi.spyOn(controller, "installUpdate").mockResolvedValueOnce({
      accepted: false,
      state: controller.publicState(),
    });
    await expect(h.invoke(INSTALL)).resolves.toMatchObject({
      accepted: false,
      state: { status: "ready" },
    });
    expect(h.approve).toHaveBeenCalledOnce();
    expect(h.revoke).toHaveBeenCalledOnce();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(h.canQuit()).toBe(false);
    expect(h.closings.map((message) => message.kind)).toEqual(["proceed", "cancelled"]);
    expect(h.closings[1]?.roundId).toBe(h.requests[0]);
  });

  it("revokes after restart failure and lets the shared controller retry", async () => {
    const h = harness();
    const { updater } = await h.start();
    updater.emit("checking-for-update");
    updater.emit("update-available", { version: "1.2.4" });
    h.invoke(DOWNLOAD, {});
    updater.emit("update-downloaded", { version: "1.2.4" });
    updater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error("restart failed");
    });
    await expect(h.invoke(INSTALL)).resolves.toMatchObject({
      accepted: false,
      state: { status: "ready" },
    });
    expect(h.canQuit()).toBe(false);
    await expect(h.invoke(INSTALL)).resolves.toMatchObject({ accepted: true });
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
    expect(h.canQuit()).toBe(true);
  });

  it("on Windows, quits on Restart and starts the installer only for the restart a window did not go back on", async () => {
    for (const goesBack of [false, true]) {
      const h = harness();
      const { updater, quit, exit } = await h.start({ platform: "win32" });
      updater.emit("checking-for-update");
      updater.emit("update-available", { version: "1.2.4" });
      h.invoke(DOWNLOAD, {});
      updater.emit("update-downloaded", { version: "1.2.4" });
      await expect(h.invoke(INSTALL)).resolves.toMatchObject({ accepted: true });
      expect(quit).toHaveBeenCalledOnce();
      expect(updater.quitAndInstall).not.toHaveBeenCalled();
      expect(h.canQuit()).toBe(true);
      if (goesBack) h.exitRounds.answer(1, h.requests[0]!, "cancel");
      exit(0);
      if (goesBack) expect(updater.install).not.toHaveBeenCalled();
      else expect(updater.install).toHaveBeenCalledExactlyOnceWith(false, true);
    }
  });
});
