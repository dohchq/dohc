import { EventEmitter } from "node:events";
import { join } from "node:path";
import type {
  BrowserWindow,
  Menu,
  MenuItem,
  MenuItemConstructorOptions,
  WebContents,
  KeyboardEvent,
} from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopWindows } from "./desktopWindows";
import { RendererWorkspaceSessionOwner } from "./rendererWorkspaceSessionOwner";
import { CHANNELS } from "../ipc/channels";
import type { WorkspaceSummary } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettingsResult } from "../settings/userSettings";
import {
  createWorkspaceRootApproval,
  registerWorkspaceRegistryIpcHandlers,
} from "../ipc/workspaceRegistryIpc";
import { createWorkspaceFolderWithFreshness as createWorkspaceFolder } from "../workspaces/createWorkspaceFolder";
import { createRegistryStore } from "../workspaces/registryStore";
import { workspaceSummariesFrom } from "../workspaces/workspaceSummaryProjection";
import { createTestScratch } from "../workspaces/testTemp";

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
function click(entry: MenuItemConstructorOptions, window?: BrowserWindow) {
  entry.click!({} as MenuItem, window, {} as KeyboardEvent);
}

afterEach(() => vi.restoreAllMocks());

describe("desktop workspace windows", () => {
  it("reopens the last activated workspace after its window closes", async () => {
    const f = fixture();
    const rows = [workspace("a"), workspace("b")];
    const previous = new Window();
    f.windows.trackWorkspaceWindow(previous.native);
    await f.windows.sendWorkspaceActivated(previous.native, rows[1]!);
    previous.destroy();

    const reopened = await f.windows.showOrCreateMainWindow();
    expect(f.windows.prioritizePreferredWorkspace(rows, reopened.webContents)).toEqual([
      rows[1],
      rows[0],
    ]);
    expect(f.windows.prioritizePreferredWorkspace(rows, previous.webContents.native)).toBe(rows);
    expect(f.windows.prioritizePreferredWorkspace(rows, new Contents().native)).toBe(rows);
    reopened.destroy();
  });

  it("tracks workspace windows separately from utility windows and forgets closed windows", () => {
    const f = fixture();
    const utility = new Window();
    const first = new Window();
    const second = new Window();
    f.all.push(utility, first, second);
    f.windows.trackWorkspaceWindow(first.native);
    f.windows.trackWorkspaceWindow(second.native);
    expect(f.windows.liveWorkspaceWindow()).toBe(first.native);
    expect(f.windows.targetWindow(undefined)).toBe(first.native);
    // The hidden export window shows nothing, so it is never a target.
    expect(f.windows.targetWindow(utility.native)).toBe(first.native);
    first.destroy();
    expect(f.windows.workspaceWindows.allLive()).toEqual([second.native]);
    second.destroy();
    expect(f.windows.liveWorkspaceWindow()).toBeUndefined();
    expect(f.windows.targetWindow(utility.native)).toBeUndefined();
    const manager = f.windows.showOrCreateManagerWindow();
    expect(f.windows.targetWindow(utility.native)).toBe(manager);
  });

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
    f.all[0]!.finishLoad();
    f.all[1]!.finishLoad();
    expect(await first).toBe(await second);
    expect(await other).not.toBe(await first);
    expect(f.all[0]!.webContents.send).toHaveBeenCalledTimes(1);
  });

  // Activation is sent, but the renderer has not opened its session yet, so
  // the caller's session lookup still says nothing shows the workspace.

  it("leaves preference and the active renderer intact when the reload document is stale", async () => {
    const f = fixture();
    const sender = new Contents();
    const session = await f.sessions.open(
      sender.native,
      { workspaceId: "b", attachmentId: Symbol("b") },
      "current",
    );
    f.windows.setPreferredWorkspaceId("a", sender.native);
    expect(await f.windows.prepareForRendererReload(sender.native, "old")).toBe(false);
    expect(f.sessions.current(sender.native)).toBe(session);
    expect(
      f.windows.prioritizePreferredWorkspace([workspace("a"), workspace("b")], sender.native)[0]!
        .workspaceId,
    ).toBe("a");
    await f.sessions.retireAfterCrash(sender.native);
  });
});

describe("desktop window zoom", () => {
  it("seeds before window creation and never overwrites a newer applied zoom with a later seed", () => {
    const f = fixture();
    const window = new Window();
    f.windows.seedZoomLevel(1);
    f.windows.seedZoomLevel(3);
    f.windows.trackWorkspaceWindow(window.native);
    expect(window.webContents.setZoomLevel).toHaveBeenCalledWith(1);
    f.windows.applyZoomLevelToWindows(2);
    f.windows.seedZoomLevel(4);
    expect(window.webContents.setZoomLevel).toHaveBeenLastCalledWith(2);
  });
});

describe("desktop native menus", () => {
  it("refreshes native menu entries from registry writes by the create and attach IPC handlers", async () => {
    const home = await createTestScratch("registry-native-menu-");
    const state = await createTestScratch("registry-native-menu-state-");
    const registryFile = join(home, "state", "workspaces.json");
    const registry = createRegistryStore(registryFile);
    const workspaceSummaries = () => workspaceSummariesFrom(registry.list());
    const f = fixture("win32", workspaceSummaries);
    const roots = createWorkspaceRootApproval(() => home);
    const handlers = new Map<
      string,
      (event: { trusted: boolean; sender: WebContents }, payload: unknown) => unknown
    >();
    registerWorkspaceRegistryIpcHandlers<{ trusted: boolean; sender: WebContents }>({
      registerHandler: (channel, handler) => {
        handlers.set(channel, handler);
      },
      assertTrustedSender: (event) => {
        if (!event.trusted) throw new Error("untrusted");
      },
      app: { isPackaged: true },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      roots,
      effectiveHome: () => home,
      stateDir: () => state,
      workspaceSummaries,
      prioritizePreferredWorkspace: (rows, event) =>
        f.windows.prioritizePreferredWorkspace(rows, event.sender),
      createWorkspaceFolder,
      registerPhysicalWorkspace: registry.register,
      thisComputer: () => ({ installId: "install-here", label: "This Mac" }),
      trustNewWorkspace: async () => undefined,
      forgetWorkspace: async () => undefined,
      showItemInFolder: () => undefined,
      forgetAccessSaved: async () => undefined,
      openWorkspaceWindow: async () => undefined,
      openWorkspaceManager: () => undefined,
      closeWindowOf: () => undefined,
      forgottenShareViews: {
        reopen: async (workspace, register) => {
          register(workspace);
          return workspace;
        },
      },
      refreshNativeWorkspaceSurfaces: f.windows.refreshNativeWorkspaceSurfaces,
      desktopMarks: { mark: () => undefined, measureSince: () => undefined },
    });
    const invoke = async (channel: string, payload?: unknown, sender = new Contents().native) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing registered handler ${channel}`);
      return handler({ trusted: true, sender }, payload);
    };
    const recentEntries = () => submenu(item(f, "File", "Open recent"));
    f.windows.refreshNativeWorkspaceSurfaces();
    expect(recentEntries()).toEqual([{ label: "No recent workspaces", enabled: false }]);
    const root = (await invoke(CHANNELS.getDefaultWorkspaceRoot)) as string;
    const created = (await invoke(CHANNELS.createLocalWorkspace, {
      rootPath: join(root, "Created Project"),
      kind: "personal",
    })) as WorkspaceSummary;
    expect(createRegistryStore(registryFile).list()).toEqual([created]);
    expect(recentEntries()).toMatchObject([
      { label: "Created Project", sublabel: created.rootPath },
    ]);
    expect(f.templates).toHaveLength(2);

    const attachedPath = roots.usableRoot(join(root, "Attached Project"));
    const { workspace: attached } = await createWorkspaceFolder({
      rootPath: attachedPath,
      homeDir: home,
      stateDir: state,
      kind: "shared",
      computer: { installId: "install-here", label: "This Mac" },
      workspaceId: "attached-workspace",
    });
    await expect(
      invoke(CHANNELS.attachWorkspaceFolder, { rootPath: attachedPath }),
    ).resolves.toEqual(attached);
    expect(createRegistryStore(registryFile).list()).toEqual([created, attached]);
    expect(recentEntries()).toMatchObject([
      { label: "Created Project", sublabel: created.rootPath },
      { label: "Attached Project", sublabel: attached.rootPath },
    ]);
    expect(f.templates).toHaveLength(3);
    expect(f.dependencies.Menu.setApplicationMenu).toHaveBeenCalledTimes(3);
    expect(vi.mocked(f.dependencies.app.addRecentDocument).mock.calls).toEqual([
      [created.rootPath],
      [attached.rootPath],
      [created.rootPath],
    ]);
    expect(vi.mocked(f.dependencies.app.setUserTasks).mock.calls.at(-1)![0]).toMatchObject([
      { title: "Open Created Project", description: created.rootPath },
      { title: "Open Attached Project", description: attached.rootPath },
    ]);
    await expect(
      invoke(CHANNELS.attachWorkspaceFolder, { rootPath: attachedPath }),
    ).rejects.toThrow("already attached");
    expect(f.templates).toHaveLength(3);
    expect(createRegistryStore(registryFile).list()).toEqual([created, attached]);

    const target = new Window();
    f.windows.trackWorkspaceWindow(target.native);
    click(recentEntries()[1]!, target.native);
    expect(target.webContents.send).toHaveBeenCalledOnce();
    expect(target.webContents.send).toHaveBeenCalledWith(CHANNELS.workspaceActivated, attached);
    await expect(
      invoke(CHANNELS.getWorkspaceRegistry, undefined, target.webContents.native),
    ).resolves.toEqual({ workspaces: [attached, created] });
  });

  it("disables File's creates the focused window's workspace refuses, and rebuilds only when they change", async () => {
    const f = fixture();
    const member = new Window();
    const owned = new Window();
    f.windows.trackWorkspaceWindow(member.native);
    f.windows.trackWorkspaceWindow(owned.native);
    await f.sessions.open(
      member.webContents.native,
      { workspaceId: "a", attachmentId: Symbol("a") },
      "document",
    );
    await f.sessions.open(
      owned.webContents.native,
      { workspaceId: "b", attachmentId: Symbol("b") },
      "document",
    );
    // A member at View, or anyone while another account is signed in.
    f.offers.a = { write: false, folder: false, collection: false };
    const creates = () =>
      ["New page", "New folder", "New Collection", "Import files"].map(
        (label) => item(f, "File", label).enabled,
      );

    f.setFocused(member);
    f.windows.refreshApplicationMenuOffers();
    expect(creates()).toEqual([false, false, false, false]);
    // What reads stays.
    expect(item(f, "File", "Export workspace as ZIP").enabled).toBe(true);

    const built = f.templates.length;
    f.windows.refreshApplicationMenuOffers();
    expect(f.templates).toHaveLength(built);

    f.setFocused(owned);
    f.windows.refreshApplicationMenuOffers();
    expect(creates()).toEqual([true, true, true, true]);

    // A member at Edit: pages and imports, but no folder or Collection.
    f.offers.a = { write: true, folder: false, collection: false };
    f.setFocused(member);
    f.windows.refreshApplicationMenuOffers();
    expect(creates()).toEqual([true, false, false, true]);
  });

  it("disables what needs a workspace while the focused window has none open", async () => {
    const f = fixture();
    const first = new Window();
    f.windows.trackWorkspaceWindow(first.native);
    f.setFocused(first);
    f.windows.refreshApplicationMenuOffers();
    expect(item(f, "File", "New page").enabled).toBe(false);
    expect(item(f, "File", "Open workspace folder…").enabled).toBe(true);

    await f.sessions.open(
      first.webContents.native,
      { workspaceId: "a", attachmentId: Symbol("a") },
      "document",
    );
    f.windows.refreshApplicationMenuOffers();
    expect(item(f, "File", "New page").enabled).toBe(true);
  });

  it("enables what needs a workspace once the last window without one closes", () => {
    const f = fixture("darwin");
    const only = new Window();
    f.windows.trackWorkspaceWindow(only.native);
    f.setFocused(only);
    f.windows.refreshApplicationMenuOffers();
    expect(item(f, "File", "New page").enabled).toBe(false);

    f.setFocused(undefined);
    only.emit("closed");
    expect(item(f, "File", "New page").enabled).toBe(true);
  });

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

  it("offers Edit's Undo and Redo to a dohc page, and leaves any other page to Chromium", () => {
    const f = fixture("darwin");
    const dohc = new Window();
    f.windows.trackWorkspaceWindow(dohc.native);
    f.windows.refreshApplicationMenu();
    const undo = item(f, "Edit", "Undo");
    const redo = item(f, "Edit", "Redo");

    f.setFocusedContents(dohc.webContents);
    click(undo);
    click(redo);
    expect(dohc.webContents.send.mock.calls).toEqual([
      [CHANNELS.editHistory, "undo"],
      [CHANNELS.editHistory, "redo"],
    ]);
    expect(dohc.webContents.undo).not.toHaveBeenCalled();

    const app = new Contents();
    f.setFocusedContents(app);
    click(undo);
    click(redo);
    expect(app.undo).toHaveBeenCalledOnce();
    expect(app.redo).toHaveBeenCalledOnce();
    expect(app.send).not.toHaveBeenCalled();

    f.setFocusedContents(undefined);
    click(undo);
    expect(f.dependencies.createMainWindow).not.toHaveBeenCalled();
  });

  it("opens one window for menu commands chosen with none open, and sends each once, in order, when it loads", async () => {
    const f = fixture("darwin");
    f.windows.refreshApplicationMenu();
    const appMenu = submenu(f.templates.at(-1)![0]!);
    click(appMenu.find((entry) => entry.label === "Settings…")!);
    click(item(f, "File", "New page"));
    click(item(f, "File", "Close tab"));
    expect(f.dependencies.createMainWindow).toHaveBeenCalledOnce();
    const created = f.all[0]!;
    expect(f.windows.workspaceWindows.allLive()).toEqual([created.native]);
    expect(created.webContents.send).not.toHaveBeenCalled();
    created.emit("ready-to-show");
    expect(created.show).toHaveBeenCalledOnce();
    expect(created.focus).toHaveBeenCalledOnce();
    created.finishLoad();
    await vi.waitFor(() => expect(created.webContents.send).toHaveBeenCalledTimes(3));
    expect(created.webContents.send.mock.calls).toEqual([
      [CHANNELS.menuCommand, "settings"],
      [CHANNELS.menuCommand, "new-file"],
      [CHANNELS.menuCommand, "close-tab"],
    ]);
    click(item(f, "File", "New folder"));
    expect(created.webContents.send).toHaveBeenLastCalledWith(CHANNELS.menuCommand, "new-folder");
    expect(created.webContents.send).toHaveBeenCalledTimes(4);
  });
});

it("sends agent hues only to each window's currently admitted workspace", async () => {
  const f = fixture();
  const first = new Window(),
    same = new Window(),
    other = new Window(),
    utility = new Window();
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
  expect(utility.webContents.send).not.toHaveBeenCalled();
  await f.sessions.retireAfterCrash(first.webContents.native);
  first.webContents.send.mockClear();
  f.windows.broadcastAgentColor(event);
  expect(first.webContents.send).not.toHaveBeenCalled();
});
