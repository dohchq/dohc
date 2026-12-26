import { EventEmitter } from "node:events";
import type { BrowserWindow, Menu, MenuItemConstructorOptions, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopWindows } from "./desktopWindows";
import { RendererWorkspaceSessionOwner } from "./rendererWorkspaceSessionOwner";
import { CHANNELS } from "../ipc/channels";
import type { WorkspaceSummary } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettingsResult } from "../settings/userSettings";

let nextSender = 1;
class Contents extends EventEmitter {
  readonly id = nextSender++;
  destroyed = false;
  // A loaded renderer unless the window was just created.
  url = "app://renderer";
  loading = false;
  setZoomLevel = vi.fn();
  send = vi.fn();
  undo = vi.fn();
  redo = vi.fn();
  isDestroyed() {
    return this.destroyed;
  }
  // As in Electron, a destroyed webContents throws on use.
  isCrashed() {
    if (this.destroyed) throw new TypeError("Object has been destroyed");
    return false;
  }
  getURL() {
    return this.url;
  }
  isLoadingMainFrame() {
    return this.loading;
  }
  get native(): WebContents {
    return this as unknown as WebContents;
  }
}

class Window extends EventEmitter {
  readonly webContents = new Contents();
  destroyed = false;
  minimized = false;
  show = vi.fn();
  focus = vi.fn();
  restore = vi.fn();
  isDestroyed() {
    return this.destroyed;
  }
  isMinimized() {
    return this.minimized;
  }
  destroy() {
    this.destroyed = true;
    this.emit("closed");
  }
  get native(): BrowserWindow {
    return this as unknown as BrowserWindow;
  }
  startLoad() {
    this.webContents.url = "";
    this.webContents.loading = true;
    return this;
  }
  finishLoad() {
    this.webContents.url = "app://renderer";
    this.webContents.loading = false;
    this.webContents.emit("did-finish-load");
  }
  failLoad(isMainFrame = true) {
    this.webContents.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      "app://renderer",
      isMainFrame,
    );
  }
}

type Dependencies = Parameters<typeof createDesktopWindows>[0];
const workspace = (
  workspaceId: string,
  rootPath = `C:\\work\\${workspaceId}`,
): WorkspaceSummary => ({
  workspaceId,
  rootPath,
  kind: "personal",
  mode: "local-first",
});
const settings = (zoomLevel = 0): DesktopUserSettingsResult => ({
  settings: {
    ...structuredClone(DEFAULT_USER_SETTINGS),
    appearance: {
      ...DEFAULT_USER_SETTINGS.appearance,
      zoomLevel,
    },
  },
  source: "stored",
});

function fixture(
  platform: NodeJS.Platform = "win32",
  workspaceSummaries?: Dependencies["workspaceSummaries"],
) {
  let stored = settings();
  let read: Dependencies["readCachedUserSettingsFile"] = async () => structuredClone(stored);
  let ready = true;
  let canInstall = false;
  let focused: Window | undefined;
  let focusedContents: Contents | undefined;
  const offers: Record<string, ReturnType<Dependencies["createOffersFor"]>> = {};
  let rows = [workspace("a"), workspace("b")];
  let retirement: () => Promise<void> = async () => undefined;
  const sessions = new RendererWorkspaceSessionOwner<WebContents>({
    retirement: {
      retireSender: () => ({
        requiredForAdmission: retirement(),
        detachedFromAdmission: Promise.resolve(),
      }),
      retireWorkspace: async () => undefined,
    },
  });
  let currentSessions = sessions;
  const all: Window[] = [];
  const createdOptions: Array<Parameters<Dependencies["createMainWindow"]>[0]> = [];
  const templates: MenuItemConstructorOptions[][] = [];
  const dependencies: Dependencies = {
    app: {
      isReady: () => ready,
      isPackaged: false,
      getVersion: () => "1.2.3",
      clearRecentDocuments: vi.fn(),
      addRecentDocument: vi.fn(),
      setUserTasks: vi.fn(() => true),
      setAboutPanelOptions: vi.fn(),
    },
    Menu: {
      buildFromTemplate: vi.fn((template) => {
        templates.push(template);
        return { template } as unknown as Menu;
      }),
      setApplicationMenu: vi.fn(),
    },
    dialog: {
      showErrorBox: vi.fn(),
      showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
    },
    process: { platform, execPath: "C:\\dohc\\dohc.exe", argv: [] },
    workspaceSummaries: workspaceSummaries ?? vi.fn(() => rows),
    currentUpdateState: vi.fn(() => ({ canInstall })),
    focusedWindow: () => focused?.native ?? null,
    focusedWebContents: () => focusedContents?.native ?? null,
    createOffersFor: (workspaceId) =>
      offers[workspaceId] ?? { write: true, folder: true, collection: true },
    stateDir: () => "state",
    readCachedUserSettingsFile: vi.fn((directory) => read(directory)),
    stepWindowZoom: vi.fn(async () => structuredClone(stored)),
    createMainWindow: vi.fn((options) => {
      createdOptions.push(options);
      const window = new Window().startLoad();
      all.push(window);
      return window.native;
    }),
    preloadArguments: ["--dohc-dev-tools"],
    versionRounds: { join: vi.fn() },
    get rendererWorkspaceSessions() {
      return currentSessions;
    },
  };
  const windows = createDesktopWindows(dependencies);
  return {
    windows,
    dependencies,
    sessions,
    all,
    templates,
    createdOptions,
    setRead: (value: typeof read) => {
      read = value;
    },
    setStored: (value: typeof stored) => {
      stored = value;
    },
    setRows: (value: typeof rows) => {
      rows = value;
    },
    setReady: (value: boolean) => {
      ready = value;
    },
    setCanInstall: (value: boolean) => {
      canInstall = value;
    },
    setFocused: (value: Window | undefined) => {
      focused = value;
    },
    setFocusedContents: (value: Contents | undefined) => {
      focusedContents = value;
    },
    offers,
    setRetirement: (value: typeof retirement) => {
      retirement = value;
    },
    setSessions: (value: typeof sessions) => {
      currentSessions = value;
    },
  };
}

function submenu(item: MenuItemConstructorOptions): MenuItemConstructorOptions[] {
  if (!Array.isArray(item.submenu)) throw new Error("Expected menu template submenu");
  return item.submenu;
}
function item(f: ReturnType<typeof fixture>, menu: string, label: string) {
  const root = f.templates.at(-1)!.find((entry) => entry.label === menu)!;
  const entry = submenu(root).find((child) => child.label === label);
  if (!entry) throw new Error(`Missing ${menu}/${label}`);
  return entry;
}

afterEach(() => vi.restoreAllMocks());

describe("desktop workspace windows", () => {
  it("focuses an existing workspace window and creates a tracked window only when none exists", async () => {
    const f = fixture();
    const existing = new Window();
    existing.minimized = true;
    f.windows.trackWorkspaceWindow(existing.native);
    f.all.push(existing);
    expect(await f.windows.showOrCreateMainWindow()).toBe(existing.native);
    expect(existing.restore).toHaveBeenCalledOnce();
    expect(existing.show).toHaveBeenCalledOnce();
    expect(existing.focus).toHaveBeenCalledOnce();
    expect(f.dependencies.createMainWindow).not.toHaveBeenCalled();
    existing.destroy();
    f.all.length = 0;
    f.windows.showOrCreateManagerWindow();
    f.windows.seedZoomLevel(2);
    const created = await f.windows.showOrCreateMainWindow();
    const native = f.all[1]!;
    expect(created).toBe(native.native);
    expect(f.windows.workspaceWindows.allLive()).toEqual([created]);
    expect(f.createdOptions[1]?.beforeRendererReload).toBe(f.windows.prepareAfterRendererCrash);
    expect(native.webContents.setZoomLevel).toHaveBeenCalledWith(2);
    expect(native.show).not.toHaveBeenCalled();
    native.emit("ready-to-show");
    expect(native.show).toHaveBeenCalledOnce();
    expect(native.focus).toHaveBeenCalledOnce();
  });

  it("rejects an open whose window closes or fails to load, and cleans up", async () => {
    const f = fixture();
    const closed = f.windows.openWorkspaceInWindow(workspace("a"), () => false);
    const first = f.all[0]!;
    const loadListeners = first.webContents.listenerCount("did-finish-load");
    first.destroy();
    await expect(closed).rejects.toThrow("closed before it finished loading");
    expect(first.webContents.listenerCount("did-finish-load")).toBe(loadListeners - 1);
    expect(first.webContents.listenerCount("did-fail-load")).toBe(0);
    first.finishLoad();
    expect(first.webContents.send).not.toHaveBeenCalled();

    const failed = f.windows.openWorkspaceInWindow(workspace("a"), () => false);
    const second = f.all[1]!;
    second.failLoad(false);
    second.failLoad(true);
    await expect(failed).rejects.toThrow("ERR_NAME_NOT_RESOLVED");
    expect(second.destroyed).toBe(true);
    expect(second.webContents.listenerCount("did-fail-load")).toBe(0);
    expect(second.webContents.send).not.toHaveBeenCalled();
    expect(f.windows.workspaceWindows.allLive()).toEqual([]);
  });

  it("coalesces concurrent opens of one workspace until activation lands", async () => {
    const f = fixture();
    const first = f.windows.openWorkspaceInWindow(workspace("a"), () => false);
    const second = f.windows.openWorkspaceInWindow(workspace("a"), () => false);
    const other = f.windows.openWorkspaceInWindow(workspace("b"), () => false);
    expect(f.dependencies.createMainWindow).toHaveBeenCalledTimes(2);
    f.all[0]!.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "app://renderer", true);
    f.all[0]!.finishLoad();
    f.all[1]!.finishLoad();
    expect(await first).toBe(await second);
    expect(await other).not.toBe(await first);
    expect(f.all[0]!.webContents.send).toHaveBeenCalledTimes(1);
  });
});

describe("desktop native menus", () => {
  it("keeps isolated test workspaces out of native recents while refreshing its own menu", () => {
    const f = fixture();
    f.dependencies.process.argv.push("--dohc-isolated-test");
    f.windows.refreshNativeWorkspaceSurfaces();
    f.setRows([workspace("c")]);
    f.windows.refreshNativeWorkspaceSurfaces();
    expect(f.dependencies.app.clearRecentDocuments).not.toHaveBeenCalled();
    expect(f.dependencies.app.addRecentDocument).not.toHaveBeenCalled();
    expect(f.dependencies.app.setUserTasks).not.toHaveBeenCalled();
    expect(submenu(item(f, "File", "Open recent"))).toHaveLength(1);
  });
});

it("sends agent hues only to each window's currently admitted workspace", async () => {
  const f = fixture();
  const first = new Window(),
    same = new Window(),
    other = new Window();
  for (const window of [first, same, other]) f.windows.trackWorkspaceWindow(window.native);
  await f.sessions.open(
    first.webContents.native,
    { ...workspace("a"), attachmentId: Symbol() },
    "doc-first",
  );
  await f.sessions.open(
    same.webContents.native,
    { ...workspace("a"), attachmentId: Symbol() },
    "doc-same",
  );
  await f.sessions.open(
    other.webContents.native,
    { ...workspace("b"), attachmentId: Symbol() },
    "doc-other",
  );
  const event = { workspaceId: "a", group: "issued", hue: "blue" } as const;
  f.windows.broadcastAgentColor(event);
  for (const window of [first, same])
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.agentColorChanged,
      event,
    );
  expect(other.webContents.send).not.toHaveBeenCalled();
  await f.sessions.retireAfterCrash(first.webContents.native);
  first.webContents.send.mockClear();
  f.windows.broadcastAgentColor(event);
  expect(first.webContents.send).not.toHaveBeenCalled();
});

it("holds no version change back once a window closes, crashes or loads another page", () => {
  const { windows, dependencies } = fixture();
  const { join } = dependencies.versionRounds!;
  const window = new Window();
  windows.trackWorkspaceWindow(window.native);
  const { id } = window.native.webContents;
  expect(join).not.toHaveBeenCalled();
  for (const [step, event] of ["render-process-gone", "did-navigate"].entries()) {
    window.webContents.emit(event);
    expect(join).toHaveBeenCalledTimes(step + 1);
  }
  window.destroy();
  expect(join).toHaveBeenCalledTimes(3);
  expect(join).toHaveBeenLastCalledWith(id, null);
});
