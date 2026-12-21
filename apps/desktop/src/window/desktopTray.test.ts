import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MenuItemConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopTray } from "./desktopTray";
import { createChatDispatchService } from "../agents/chatDispatchService";
import { listAgents } from "../settings/userSettings";
import { readCachedUserSettingsFile, replaceUserSettingsFile } from "../settings/userSettingsStore";
import { settingsWithAgent } from "../testing/agentSettings";
import { createTestScratch } from "../workspaces/testTemp";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    for (const close of cleanups.splice(0).reverse()) await close();
  } finally {
    vi.restoreAllMocks();
  }
});

async function harness(platform: NodeJS.Platform = "win32", packaged = false) {
  const root = await createTestScratch("desktop-tray-");
  const stateRoot = join(root, "state");
  const moduleDirectory = join(root, "dist", "main");
  const resourcesPath = join(root, "resources");
  const iconRoot = packaged ? resourcesPath : join(root, "build");
  await mkdir(iconRoot, { recursive: true });
  const configure = (enabled: boolean) =>
    replaceUserSettingsFile(
      stateRoot,
      settingsWithAgent({ name: "Nova", enabled, launch: { command: "agent run" } }),
    );
  await configure(true);
  const service = createChatDispatchService({
    workspaceFor: () => null,
    listOpenWorkspaces: () => [],
    listSyncWorkspaces: () => [],
    listRoomShares: async () => ({ kind: "owner", ownerUserId: null, grants: [] }),
    agentToolVersion: async () => null,
    chatStoreFor: () => {
      throw new Error("No workspace should be opened");
    },
    dispatchStoreFor: () => {
      throw new Error("No dispatch store should be opened");
    },
    readDispatchAgents: async () =>
      listAgents((await readCachedUserSettingsFile(stateRoot)).settings),
    stateDir: () => stateRoot,
    appRoot: () => root,
    isPackaged: () => packaged,
    queueSync: () => undefined,
    onMessagePosted: () => undefined,
    setRunAttribution: () => undefined,
  });
  cleanups.push(() => service.stop());
  class Image {
    readonly setTemplateImage = vi.fn((_value: boolean) => undefined);
    constructor(readonly path: string) {}
  }
  const created: Tray[] = [];
  class Tray {
    menu: MenuItemConstructorOptions[] = [];
    readonly setContextMenu = vi.fn((menu: MenuItemConstructorOptions[]) => {
      this.menu = menu;
    });
    readonly setToolTip = vi.fn((_text: string) => undefined);
    readonly setImage = vi.fn((_image: Image) => undefined);
    readonly destroy = vi.fn(() => undefined);
    readonly listeners = new Map<string, () => void>();
    constructor(readonly image: Image) {
      created.push(this);
    }
    on(event: "double-click", listener: () => void) {
      this.listeners.set(event, listener);
      return this;
    }
  }
  const app = { isPackaged: packaged, quit: vi.fn() };
  const runtime = { platform, resourcesPath: resourcesPath as string | undefined };
  const theme = { shouldUseDarkColors: false };
  const readSettings = vi.fn(readCachedUserSettingsFile);
  const createImage = vi.fn((path: string) => new Image(path));
  const buildMenu = vi.fn((template: MenuItemConstructorOptions[]) => template);
  const showWindow = vi.fn(async () => undefined);
  let lifecycle: { isQuitting(): boolean } | undefined;
  let schedules = 0;
  const notices: Notice[] = [];
  class Notice {
    readonly listeners = new Map<string, () => void>();
    readonly show = vi.fn(() => undefined);
    constructor(readonly options: { title: string; body: string }) {
      notices.push(this);
    }
    on(event: "click", listener: () => void) {
      this.listeners.set(event, listener);
      return this;
    }
  }
  const linuxTrayShown = vi.fn(async () => false);
  let windowOpen = false;
  const owner = createDesktopTray({
    app,
    process: runtime,
    moduleDirectory,
    Menu: { buildFromTemplate: buildMenu },
    nativeImage: { createFromPath: createImage },
    nativeTheme: theme,
    Tray,
    Notification: Notice,
    linuxTrayShown,
    hasWindow: () => windowOpen,
    readCachedUserSettingsFile: readSettings,
    stateDir: () => stateRoot,
    chatDispatchService: service,
    showOrCreateMainWindow: showWindow,
    runningSchedules: () => schedules,
    get appLifecycle() {
      if (!lifecycle) throw new Error("Lifecycle has not been constructed");
      return lifecycle;
    },
  });
  lifecycle = { isQuitting: () => false };
  return {
    root,
    iconRoot,
    resourcesPath,
    stateRoot,
    created,
    service,
    app,
    runtime,
    theme,
    owner,
    readSettings,
    createImage,
    buildMenu,
    showWindow,
    configure,
    notices,
    linuxTrayShown,
    asset: async (name: string) => {
      const path = join(iconRoot, name);
      await writeFile(path, "native image fixture");
      return path;
    },
    setLifecycle: (value: { isQuitting(): boolean }) => {
      lifecycle = value;
    },
    setSchedules: (count: number) => {
      schedules = count;
    },
    setWindowOpen: (open: boolean) => {
      windowOpen = open;
    },
    click: (index: number, checked = false) => {
      const item = created.at(-1)?.menu[index];
      if (!item?.click) throw new Error("Missing tray action");
      Reflect.apply(item.click, undefined, [{ checked }]);
    },
  };
}

describe("desktop tray owner", () => {
  it("routes tray actions and keeps the checkbox tied to the real dispatch pause state", async () => {
    const h = await harness();
    await h.asset("icon-light.png");
    await h.owner.refreshDispatchTray();
    h.click(1, true);
    expect(h.service.isPaused()).toBe(true);
    expect(h.created[0]!.menu[1]?.checked).toBe(true);
    h.service.setPaused(false);
    await h.owner.refreshDispatchTray();
    expect(h.created[0]!.menu[1]?.checked).toBe(false);
    h.click(0);
    h.created[0]!.listeners.get("double-click")!();
    h.click(3);
    expect(h.showWindow).toHaveBeenCalledTimes(2);
    expect(h.app.quit).toHaveBeenCalledTimes(1);
    expect(h.created).toHaveLength(1);
  });
});
