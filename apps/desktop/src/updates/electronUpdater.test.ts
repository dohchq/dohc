import { describe, expect, it, vi } from "vitest";
import {
  linuxPackageInstallFailure,
  startAutoUpdates,
  updateFeedOverride,
  type AutoUpdateController,
} from "./electronUpdater";
import { UpdateStateEvent } from "../ipc/bridgeContract";

type Listener = (...args: unknown[]) => void;

function fakeUpdater() {
  const listeners = new Map<string, Listener[]>();
  let channel: string | undefined;
  const updater = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    get channel(): string | undefined {
      return channel;
    },
    // electron-updater's channel setter also turns allowDowngrade on. The
    // double does the same, so a controller that sets the channel after
    // refusing downgrades fails here as it would in a packaged build.
    set channel(value: string | undefined) {
      channel = value;
      this.allowDowngrade = true;
    },
    allowPrerelease: undefined as boolean | undefined,
    allowDowngrade: undefined as boolean | undefined,
    forceDevUpdateConfig: undefined as boolean | undefined,
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => undefined),
    downloadUpdate: vi.fn(async (): Promise<unknown> => undefined),
    quitAndInstall: vi.fn(),
    install: vi.fn((_isSilent?: boolean, _isForceRunAfter?: boolean): boolean => false),
    on: vi.fn((eventName: string, listener: Listener) => {
      listeners.set(eventName, [...(listeners.get(eventName) ?? []), listener]);
    }),
    emit(eventName: string, ...args: unknown[]) {
      for (const listener of listeners.get(eventName) ?? []) listener(...args);
    },
  };
  // electron-updater's quitAndInstall is ONE-SHOT: a
  // second call returns without quitting. The double models the latch so a
  // test can never pass by relying on a re-call the dependency ignores.
  // install() spends the same latch.
  let quitAndInstallLatched = false;
  updater.quitAndInstall.mockImplementation(() => {
    if (quitAndInstallLatched) return;
    quitAndInstallLatched = true;
    updater.emit("before-quit-for-update");
  });
  updater.install.mockImplementation(() => {
    if (quitAndInstallLatched) return false;
    quitAndInstallLatched = true;
    return true;
  });
  return updater;
}

// dohc's quit handler runs first. electron-updater's own install on quit
// (BaseUpdater.addQuitHandler) runs after it: a silent install that does not
// open dohc again, skipped once an install started or on an error exit.
function fakeApp(updater: ReturnType<typeof fakeUpdater>) {
  const handlers: ((exitCode: number) => void)[] = [];
  return {
    quit: vi.fn(),
    onQuit: (handler: (exitCode: number) => void) => {
      handlers.push(handler);
    },
    exit(exitCode: number) {
      for (const handler of handlers) handler(exitCode);
      if (updater.autoInstallOnAppQuit && exitCode === 0) updater.install(true, false);
    },
  };
}

async function startWith(
  updater: ReturnType<typeof fakeUpdater> & { isUpdaterActive?: () => boolean },
  options: {
    isPackaged?: boolean;
    env?: NodeJS.ProcessEnv;
    currentVersion?: string;
    app?: ReturnType<typeof fakeApp>;
    restartApproved?: () => boolean;
    onInstallStarted?: () => void;
    stateDir?: string;
    platform?: NodeJS.Platform;
  } = {},
): Promise<AutoUpdateController | null> {
  const app = options.app ?? fakeApp(updater);
  return startAutoUpdates({
    isPackaged: options.isPackaged ?? true,
    env: options.env ?? {},
    currentVersion: options.currentVersion ?? "1.2.3",
    startupDelayMs: 60 * 60_000,
    pollIntervalMs: 60 * 60_000,
    quit: app.quit,
    onQuit: app.onQuit,
    restartApproved: options.restartApproved,
    onInstallStarted: options.onInstallStarted,
    stateDir: options.stateDir,
    importUpdater: async () => ({ autoUpdater: updater }),
    platform: options.platform ?? "win32",
  });
}

// electron-updater emits "error" with the provider's coded error, then
// rejects the check with the same error.

describe("electron updater configuration", () => {
  it("honors DOHC_UPDATE_URL only for packaged builds or explicit dev mock mode", async () => {
    expect(updateFeedOverride({ DOHC_UPDATE_URL: "https://updates.test" }, false)).toBeNull();
    expect(
      updateFeedOverride(
        { DOHC_UPDATE_URL: "https://updates.test", DOHC_DESKTOP_MOCK_UPDATES: "1" },
        false,
      ),
    ).toBe("https://updates.test");

    const ignored = fakeUpdater();
    await expect(
      startWith(ignored, {
        isPackaged: false,
        env: { DOHC_UPDATE_URL: "https://updates.test" },
      }),
    ).resolves.toBeNull();
    expect(ignored.setFeedURL).not.toHaveBeenCalled();

    const mocked = fakeUpdater();
    await startWith(mocked, {
      isPackaged: false,
      env: { DOHC_UPDATE_URL: "https://updates.test", DOHC_DESKTOP_MOCK_UPDATES: "1" },
    });
    expect(mocked.forceDevUpdateConfig).toBe(true);
    expect(mocked.setFeedURL).toHaveBeenCalledWith({
      provider: "generic",
      url: "https://updates.test",
    });
  });

  // patches/electron-updater@6.8.9.patch: upstream asks again after a cancelled prompt and then reports success.
  it("installs a .deb under one password prompt and never lets apt-get remove a package", async () => {
    const { DebUpdater } = await import("electron-updater");
    const commands: string[][] = [];
    const cancelled = (command: string[]) => {
      commands.push(command);
      throw new Error("Command pkexec exited with code 126");
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(() =>
      DebUpdater.installWithCommandRunner("dpkg", "/tmp/dohc.deb", cancelled, logger),
    ).toThrow("126");
    expect(commands).toEqual([
      [
        "dpkg",
        "-i",
        "/tmp/dohc.deb",
        "||",
        "(",
        "apt-get",
        "install",
        "-f",
        "-y",
        "--no-remove",
        "&&",
        "dpkg",
        "-i",
        "/tmp/dohc.deb",
        ")",
      ],
    ]);
  });
});

describe("electron updater actions", () => {
  it("quotes the package's path for the shell in the install command, and the update state carries the longest one", () => {
    expect(
      linuxPackageInstallFailure(
        new Error("Command sudo exited with code 1"),
        "/home/o'brien/dohc 1.2.4.deb",
      ).installCommand,
    ).toBe("sudo apt install '/home/o'\\''brien/dohc 1.2.4.deb'");
    expect(
      linuxPackageInstallFailure(
        new Error("Command sudo exited with code 1"),
        "/home/o'brien/dohc 1.2.4.rpm",
      ).installCommand,
    ).toBe("sudo dnf install '/home/o'\\''brien/dohc 1.2.4.rpm'");
    // A Linux path is at most 4,096 bytes; quoting makes each ' four characters.
    const longest = linuxPackageInstallFailure(
      new Error("Command sudo exited with code 1"),
      `/${"'".repeat(4095)}`,
    ).installCommand;
    expect(
      UpdateStateEvent.parse({
        status: "ready",
        message: "Run this command in a terminal to install it.",
        installCommand: longest,
      }).installCommand,
    ).toBe(longest);
  });
});
