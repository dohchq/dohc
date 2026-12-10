import { readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHistoryPresentationRequest } from "../workspaces/actorPresentation";
import { createSettingsIpc } from "./settingsIpc";
import { settingsOperations } from "./settingsOperations";
import { registerOperations } from "./operationTable";
import { OPERATION_TABLES } from "./operationTables";
import { WorkspaceUiState } from "./bridgeContract";
import {
  DEFAULT_USER_SETTINGS,
  type DesktopUserSettings,
  type ThemeMode,
} from "../settings/userSettings";
import * as userSettingsStore from "../settings/userSettingsStore";
import * as workspaceSettingsFile from "../workspaces/workspaceSettingsFile";
import * as uiStateStore from "../workspaces/workspaceUiState";
import { fakeLocalStateOpens } from "../testing/preparedLocalState";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import {
  createRendererWorkspaceOperationRunner,
  type ExactRendererWorkspaceOperation,
} from "../window/rendererWorkspaceOperation";
import {
  RendererWorkspaceSessionOwner,
  type RendererWorkspaceSession,
} from "../window/rendererWorkspaceSessionOwner";
import {
  createWorkspaceAuthorityOwner,
  type PhysicalWorkspace,
} from "../workspaces/workspaceAuthorityOwner";
import type { RegistryEntry } from "../workspaces/registryStore";
import { createTestScratch } from "../workspaces/testTemp";
import { settingsWithAgent } from "../testing/agentSettings";
import { deferred } from "../testing/deferred";

const DOCUMENT = "123e4567-e89b-42d3-a456-426614174001";
const state = WorkspaceUiState.parse({
  version: 3,
  activeView: "explorer",
  sidebarVisible: true,
  sidebarWidth: 320,
  editorGroups: [{ id: "main", tabs: [], activeTab: null, size: 1 }],
  activeEditorGroup: "main",
});
const settingsPayload = { settings: DEFAULT_USER_SETTINGS, base: DEFAULT_USER_SETTINGS };
const workspacePayload = { workspaceId: "workspace-a" };
const policyPayload = { ...workspacePayload, file: ".dohc/visibility.toml" };
const patchPayload = { ...workspacePayload, patch: { privacy: { confirmExternalLinks: false } } };
const uiPayload = { ...workspacePayload, state };
const localState = fakeLocalStateOpens();
const settingsRequests = [
  [settingsOperations.getUserSettings.channel, undefined],
  [settingsOperations.reloadUserSettings.channel, undefined],
  [settingsOperations.setUserSettings.channel, settingsPayload],
  [
    settingsOperations.setAppPinned.channel,
    { workspaceId: "workspace-a", appRoot: "apps/trip", pinned: true },
  ],
  [
    settingsOperations.setChatArchived.channel,
    { workspaceId: "workspace-a", channelId: "channel-1", state: "archived" },
  ],
  [settingsOperations.orderAgents.channel, { order: ["default"] }],
  [
    settingsOperations.setAgentColor.channel,
    { workspaceId: "workspace-a", group: "unknown", hue: null },
  ],
  [settingsOperations.resetUserSettings.channel, undefined],
  [settingsOperations.getUserSettingsFilePath.channel, undefined],
  [settingsOperations.openUserSettingsFile.channel, undefined],
  [settingsOperations.openWorkspaceSettingsFile.channel, workspacePayload],
  [settingsOperations.openWorkspacePolicyFile.channel, policyPayload],
  [settingsOperations.getWorkspaceSettings.channel, workspacePayload],
  [settingsOperations.setWorkspaceSettings.channel, patchPayload],
  [settingsOperations.resetWorkspaceSettings.channel, workspacePayload],
] as const;
const workspaceRequests = [
  [settingsOperations.getWorkspaceSettings.channel, workspacePayload],
  [settingsOperations.setWorkspaceSettings.channel, patchPayload],
  [settingsOperations.resetWorkspaceSettings.channel, workspacePayload],
  [settingsOperations.getWorkspaceUiState.channel, workspacePayload],
  [settingsOperations.setWorkspaceUiState.channel, uiPayload],
] as const;
const requests = [...settingsRequests, ...workspaceRequests.slice(3)];
const dispose: Array<() => Promise<void>> = [];

function sender(id: number) {
  return {
    id,
    isDestroyed: () => false,
    once(_event: "destroyed", _listener: () => void) {
      return this;
    },
  };
}
type Sender = ReturnType<typeof sender>;
type Event = { sender: Sender; trusted: boolean };
type Operation = ExactRendererWorkspaceOperation<
  PhysicalWorkspace<RegistryEntry>,
  object,
  RendererWorkspaceSession<Sender>
>;

async function harness() {
  let stateDirectory = await createTestScratch("settings-ipc-user-");
  const roots = await Promise.all([
    createTestScratch("settings-ipc-a-"),
    createTestScratch("settings-ipc-b-"),
  ]);
  const entries = new Map<string, RegistryEntry>(
    ["workspace-a", "workspace-b"].map((workspaceId, index) => [
      workspaceId,
      {
        workspaceId,
        rootPath: roots[index]!,
        kind: "personal",
        mode: "local-first",
      },
    ]),
  );
  const authorities = createWorkspaceAuthorityOwner<RegistryEntry, object>({
    findWorkspace: (id) => entries.get(id) ?? null,
    canonicalizeRoot: (root) => root,
    createState: () => ({}),
  });
  const sessions = new RendererWorkspaceSessionOwner<Sender>({
    retirement: {
      retireSender: () => ({
        requiredForAdmission: Promise.resolve(),
        detachedFromAdmission: Promise.resolve(),
      }),
      retireWorkspace: async () => undefined,
    },
  });
  const first = sender(1),
    second = sender(2);
  const open = async (value: Sender, workspaceId: string) => {
    const workspace = await authorities.withOperation(
      workspaceId,
      (operation) => operation.workspace,
    );
    return sessions.open(value, workspace, DOCUMENT);
  };
  await open(first, "workspace-a");
  await open(second, "workspace-b");
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    Sender,
    PhysicalWorkspace<RegistryEntry>,
    object,
    RendererWorkspaceSession<Sender>
  >({
    currentSession: (value) => sessions.current(value),
    withPhysicalOperation: (id, work) => authorities.withOperation(id, work),
  });
  let preferredName: string | undefined = "Before";
  const effects: Array<{ kind: string; value: unknown; persisted: DesktopUserSettings }> = [];
  const persisted = () =>
    JSON.parse(
      readFileSync(join(stateDirectory, userSettingsStore.USER_SETTINGS_FILE), "utf8"),
    ) as DesktopUserSettings;
  const setCachedNames = vi.fn((value: string | undefined) => {
    preferredName = value;
    effects.push({ kind: "name", value, persisted: persisted() });
  });
  const applyZoomLevelToWindows = vi.fn((value: number) => {
    effects.push({ kind: "zoom", value, persisted: persisted() });
  });
  const applyThemeMode = vi.fn((value: ThemeMode) => {
    effects.push({ kind: "theme", value, persisted: persisted() });
  });
  const setSpellCheckerEnabled = vi.fn<(enabled: boolean) => void>();
  const broadcastUserSettings = vi.fn();
  const publishRunners = vi.fn();
  const broadcastAgentColor = vi.fn();
  const notifyRenderer = vi.fn();
  const refreshDispatchTray = vi.fn<() => Promise<unknown>>(async () => undefined);
  const openDispatchWorkspaces = vi.fn(() => [...entries.values()]);
  const scanWorkspace = vi.fn<(workspaceId: string) => Promise<unknown>>(async () => undefined);
  const openPath = vi.fn<(path: string) => Promise<string>>(async () => "");
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const capability = createSettingsIpc<Sender, Event, Operation>({
    stateDir: () => stateDirectory,
    setCachedNames,
    applyZoomLevelToWindows,
    applyThemeMode,
    setSpellCheckerEnabled,
    refreshDispatchTray,
    openDispatchWorkspaces,
    chatDispatchService: { scanWorkspace },
    withRendererWorkspaceOperation,
    broadcastUserSettings,
    broadcastAgentColor,
    notifyRenderer,
    openPath,
    publishRunners,
    knownWorkspaceIds: () => [...entries.keys()],
  });
  registerOperations<typeof settingsOperations, Event, Operation>(
    {
      handle: (channel, handler) => {
        if (handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
        handlers.set(channel, handler);
      },
      assertTrustedSender: (event) => {
        if (!event.trusted) throw new Error("untrusted");
      },
      withActiveWorkspace: (event, id, message, work) =>
        withRendererWorkspaceOperation(event.sender, id, message, work),
    },
    settingsOperations,
    capability,
  );
  dispose.push(async () => {
    await Promise.all([sessions.retireAfterCrash(first), sessions.retireAfterCrash(second)]);
    await authorities.close();
  });
  return {
    handlers,
    effects,
    entries,
    authorities,
    sessions,
    first,
    second,
    open,
    zoom: capability.stepWindowZoom,
    changeAgent: capability.changeAgent,
    setCachedNames,
    applyZoomLevelToWindows,
    applyThemeMode,
    setSpellCheckerEnabled,
    refreshDispatchTray,
    openDispatchWorkspaces,
    scanWorkspace,
    broadcastUserSettings,
    broadcastAgentColor,
    notifyRenderer,
    publishRunners,
    openPath,
    reload: capability.reloadUserSettings,
    preferredName: () => preferredName,
    stateDirectory: () => stateDirectory,
    setStateDirectory: (value: string) => {
      stateDirectory = value;
    },
    root: entries.get("workspace-a")!.rootPath,
    otherRoot: entries.get("workspace-b")!.rootPath,
    prepareLocalState: async (ready = true, workspaceId = "workspace-a") => {
      const workspace = entries.get(workspaceId)!;
      await localState.open(workspace, ready);
      return workspace;
    },
    closeLocalState: () => localState.close(entries.get("workspace-a")!),
    invoke: async (channel: string, payload?: unknown, value = first, trusted = true) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler({ sender: value, trusted }, payload);
    },
  };
}

afterEach(async () => {
  try {
    for (const close of dispose.splice(0)) await close();
  } finally {
    vi.restoreAllMocks();
  }
});

describe("registered settings IPC", () => {
  it("rejects untrusted calls before reading, writing, or updating the application", async () => {
    const h = await harness();
    const reads = vi.spyOn(userSettingsStore, "readCachedUserSettingsFile");
    const writes = vi.spyOn(userSettingsStore, "writeUserSettingsFile");
    const workspaceReads = vi.spyOn(workspaceSettingsFile, "readWorkspaceSettingsFile");
    const workspaceWrites = vi.spyOn(workspaceSettingsFile, "saveWorkspaceSettingsFile");
    const resets = vi.spyOn(workspaceSettingsFile, "resetWorkspaceSettingsFile");
    const uiReads = vi.spyOn(uiStateStore, "readUiStateFile");
    const uiWrites = vi.spyOn(uiStateStore, "writeUiStateFile");
    for (const [channel, payload] of requests)
      await expect(h.invoke(channel, payload, h.first, false)).rejects.toThrow("untrusted");
    for (const port of [
      reads,
      writes,
      workspaceReads,
      workspaceWrites,
      resets,
      uiReads,
      uiWrites,
      h.openPath,
    ])
      expect(port).not.toHaveBeenCalled();
    expect(h.effects).toEqual([]);
    expect(h.refreshDispatchTray).not.toHaveBeenCalled();
    expect(h.scanWorkspace).not.toHaveBeenCalled();
  });

  it("rejects malformed writes and workspace payloads before file access", async () => {
    const h = await harness();
    const writes = vi.spyOn(userSettingsStore, "writeUserSettingsFile");
    const workspaceReads = vi.spyOn(workspaceSettingsFile, "readWorkspaceSettingsFile");
    const workspaceWrites = vi.spyOn(workspaceSettingsFile, "saveWorkspaceSettingsFile");
    const resets = vi.spyOn(workspaceSettingsFile, "resetWorkspaceSettingsFile");
    const uiReads = vi.spyOn(uiStateStore, "readUiStateFile");
    const uiWrites = vi.spyOn(uiStateStore, "writeUiStateFile");
    for (const channel of [
      settingsOperations.setUserSettings.channel,
      ...workspaceRequests.map(([channel]) => channel),
    ]) {
      await expect(h.invoke(channel, {})).rejects.toThrow();
    }
    await expect(
      h.invoke(settingsOperations.setUserSettings.channel, {
        settings: settingsWithAgent({ launch: { command: " " } }),
        base: DEFAULT_USER_SETTINGS,
      }),
    ).rejects.toThrow();
    await expect(
      h.invoke(settingsOperations.setWorkspaceUiState.channel, {
        ...uiPayload,
        state: { ...state, sidebarWidth: -1 },
      }),
    ).rejects.toThrow();
    for (const port of [writes, workspaceReads, workspaceWrites, resets, uiReads, uiWrites])
      expect(port).not.toHaveBeenCalled();
    expect(h.effects).toEqual([]);
  });

  it("serializes settings saves, menu zoom, and reset on the shared user queue", async () => {
    const h = await harness();
    const reached = deferred(),
      release = deferred();
    const realWrite = userSettingsStore.writeUserSettingsFile;
    const writes = vi
      .spyOn(userSettingsStore, "writeUserSettingsFile")
      .mockImplementationOnce(async (dir, settings, base) => {
        reached.resolve();
        await release.promise;
        return realWrite(dir, settings, base);
      });
    const firstSettings = {
      ...DEFAULT_USER_SETTINGS,
      profile: { preferredName: "First" },
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, zoomLevel: 1, themeMode: "dark" as const },
    };
    const nextSettings = {
      ...DEFAULT_USER_SETTINGS,
      profile: { preferredName: "Next" },
      appearance: {
        ...DEFAULT_USER_SETTINGS.appearance,
        zoomLevel: -2,
        themeMode: "light" as const,
      },
    };
    const first = h.invoke(settingsOperations.setUserSettings.channel, {
      settings: firstSettings,
      base: DEFAULT_USER_SETTINGS,
    });
    const pending = [first];
    try {
      await reached.promise;
      const next = h.invoke(settingsOperations.setUserSettings.channel, {
        settings: nextSettings,
        base: DEFAULT_USER_SETTINGS,
      });
      const zoom = h.zoom("in");
      const reset = h.invoke(settingsOperations.resetUserSettings.channel);
      pending.push(next, zoom, reset);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(h.effects).toEqual([]);
      expect(h.preferredName()).toBe("Before");
      expect(h.refreshDispatchTray).not.toHaveBeenCalled();
      release.resolve();
      await expect(first).resolves.toEqual({ settings: firstSettings, source: "stored" });
      await expect(next).resolves.toEqual({ settings: nextSettings, source: "stored" });
      await expect(zoom).resolves.toMatchObject({ settings: { appearance: { zoomLevel: -1 } } });
      await expect(reset).resolves.toEqual({ settings: DEFAULT_USER_SETTINGS, source: "stored" });
      // The zoom step reads the file the save before it wrote; reset replaces
      // the file rather than saving into it.
      expect(writes.mock.calls.map(([, settings]) => settings.appearance.zoomLevel)).toEqual([
        1, -2,
      ]);
      expect(h.setCachedNames.mock.calls).toEqual([
        ["First", []],
        ["Next", []],
        ["Next", []],
        [undefined, []],
      ]);
      expect(h.applyZoomLevelToWindows.mock.calls).toEqual([[1], [-2], [-1], [0]]);
      expect(h.applyThemeMode.mock.calls).toEqual([["dark"], ["light"], ["light"], ["system"]]);
      await expect(userSettingsStore.readUserSettingsFile(h.stateDirectory())).resolves.toEqual({
        settings: DEFAULT_USER_SETTINGS,
        source: "stored",
      });
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
    }
  });

  it("leaves name, zoom, and dispatch untouched after persistence fails and permits the next write", async () => {
    const h = await harness();
    const directory = h.stateDirectory();
    const blocked = join(directory, "not-a-directory");
    await writeFile(blocked, "keep");
    h.setStateDirectory(blocked);
    const named = { ...DEFAULT_USER_SETTINGS, profile: { preferredName: "Sam" } };
    await expect(
      h.invoke(settingsOperations.setUserSettings.channel, {
        settings: named,
        base: DEFAULT_USER_SETTINGS,
      }),
    ).rejects.toThrow();
    expect(h.preferredName()).toBe("Before");
    expect(h.effects).toEqual([]);
    expect(h.refreshDispatchTray).not.toHaveBeenCalled();
    expect(h.scanWorkspace).not.toHaveBeenCalled();
    expect(await readFile(blocked, "utf8")).toBe("keep");
    h.setStateDirectory(directory);
    await expect(h.invoke(settingsOperations.resetUserSettings.channel)).resolves.toEqual({
      settings: DEFAULT_USER_SETTINGS,
      source: "stored",
    });
    expect(h.preferredName()).toBeUndefined();
  });

  it("refuses a rules file or a .dohc folder that links outside the workspace", async () => {
    const h = await harness();
    const outside = await createTestScratch("settings-ipc-outside-");
    await writeFile(join(outside, "visibility.toml"), "");
    await mkdir(join(h.root, ".dohc"), { recursive: true });
    await symlink(join(outside, "visibility.toml"), join(h.root, ".dohc", "visibility.toml"));
    await expect(
      h.invoke(settingsOperations.openWorkspacePolicyFile.channel, policyPayload),
    ).rejects.toThrow("It isn't a regular file.");
    await rm(join(h.root, ".dohc"), { recursive: true });
    await symlink(outside, join(h.root, ".dohc"), "junction");
    await expect(
      h.invoke(settingsOperations.openWorkspacePolicyFile.channel, policyPayload),
    ).rejects.toThrow();
    expect(h.openPath).not.toHaveBeenCalled();
  });
});

describe("registered workspace settings and UI state", () => {
  it.each([
    [
      "getWorkspaceSettings",
      workspacePayload,
      "Workspace settings read stopped because this window changed workspaces.",
    ],
    [
      "setWorkspaceSettings",
      patchPayload,
      "Workspace settings save stopped because this window changed workspaces.",
    ],
    [
      "resetWorkspaceSettings",
      workspacePayload,
      "Workspace settings reset stopped because this window changed workspaces.",
    ],
    [
      "getWorkspaceUiState",
      workspacePayload,
      "UI state read stopped because this window changed workspaces.",
    ],
    [
      "setWorkspaceUiState",
      uiPayload,
      "UI state write stopped because this window changed workspaces.",
    ],
  ] as const)(
    "the %s row keeps its exact foreign-workspace refusal",
    async (name, payload, message) => {
      const row = Object.assign({}, ...OPERATION_TABLES)[name];
      expect(row).toMatchObject({
        scope: "workspace",
        guard: "active-workspace",
        inactiveMessage: message,
      });
      const h = await harness();
      await expect(h.invoke(row.channel, payload, h.second)).rejects.toThrow(new Error(message));
    },
  );

  it("refuses a workspace settings save or reset until .dohc/local is ready, with words, and makes nothing", async () => {
    const h = await harness();
    await expect(
      h.invoke(settingsOperations.getWorkspaceSettings.channel, workspacePayload),
    ).resolves.toEqual({ settings: DEFAULT_WORKSPACE_SETTINGS, source: "default" });
    await expect(
      h.invoke(settingsOperations.setWorkspaceSettings.channel, patchPayload),
    ).rejects.toThrow(
      "dohc did not save this workspace's settings because the workspace has not finished opening. Try again when it opens.",
    );
    await expect(
      h.invoke(settingsOperations.resetWorkspaceSettings.channel, workspacePayload),
    ).rejects.toThrow(
      "dohc did not reset this workspace's settings because the workspace has not finished opening. Try again when it opens.",
    );
    expect(await lstat(join(h.root, ".dohc")).catch(() => null)).toBeNull();

    await h.prepareLocalState(false);
    await expect(
      h.invoke(settingsOperations.setWorkspaceSettings.channel, patchPayload),
    ).rejects.toThrow(
      "dohc did not save this workspace's settings because it can't keep this computer's settings out of iCloud Drive. Restart dohc to try again.",
    );
    expect(await readdir(join(h.root, ".dohc", "local"))).toEqual([]);

    await h.prepareLocalState();
    await expect(
      h.invoke(settingsOperations.setWorkspaceSettings.channel, patchPayload),
    ).resolves.toMatchObject({
      settings: { privacy: { confirmExternalLinks: false } },
      source: "stored",
    });
  });

  it("suppresses a retired save response without pretending the admitted disk write was undone", async () => {
    const h = await harness();
    await h.prepareLocalState();
    const reached = deferred(),
      release = deferred();
    const realSave = workspaceSettingsFile.saveWorkspaceSettingsFile;
    vi.spyOn(workspaceSettingsFile, "saveWorkspaceSettingsFile").mockImplementationOnce(
      async (workspace, patch) => {
        const result = await realSave(workspace, patch);
        reached.resolve();
        await release.promise;
        return result;
      },
    );
    const result = h.invoke(settingsOperations.setWorkspaceSettings.channel, patchPayload);
    const rejection = expect(result).rejects.toThrow("this window changed workspaces");
    try {
      await reached.promise;
      await h.open(h.first, "workspace-b");
    } finally {
      release.resolve();
      await rejection;
    }
    await expect(
      workspaceSettingsFile.readWorkspaceSettingsFile(h.entries.get("workspace-a")!),
    ).resolves.toMatchObject({ settings: { privacy: { confirmExternalLinks: false } } });
  });

  it("denies a UI-state read from a renderer until its open admits it", async () => {
    const h = await harness();
    const fresh = sender(3);
    dispose.unshift(() => h.sessions.retireAfterCrash(fresh));
    await uiStateStore.writeUiStateFile(await h.prepareLocalState(), state);
    const uiReads = vi.spyOn(uiStateStore, "readUiStateFile");
    await expect(
      h.invoke(settingsOperations.getWorkspaceUiState.channel, workspacePayload, fresh),
    ).rejects.toThrow("UI state read stopped because this window changed workspaces.");
    expect(uiReads).not.toHaveBeenCalled();
    await h.open(fresh, "workspace-a");
    await expect(
      h.invoke(settingsOperations.getWorkspaceUiState.channel, workspacePayload, fresh),
    ).resolves.toEqual(state);
  });
});

function agentTokens(workspaceId: string) {
  return createHistoryPresentationRequest({
    source: "own-store",
    workspaceId,
    assertCurrent: () => undefined,
    installationId: "device",
    credentials: null,
    serverUrl: undefined,
    synced: false,
  })([
    { kind: "agent", agentId: "bot", onBehalfOf: "device" },
    { kind: "human", humanId: "device" },
  ]);
}
describe("personal agent colour IPC", () => {
  it("rejects unknown, human, foreign-workspace and inactive groups without saving", async () => {
    const h = await harness();
    const [agent, human] = agentTokens("workspace-a");
    const [foreign] = agentTokens("workspace-b");
    for (const group of ["unknown", human!.group, foreign!.group]) {
      await expect(
        h.invoke(settingsOperations.setAgentColor.channel, {
          workspaceId: "workspace-a",
          group,
          hue: "blue",
        }),
      ).rejects.toThrow();
    }
    await expect(
      h.invoke(
        settingsOperations.setAgentColor.channel,
        { workspaceId: "workspace-a", group: agent!.group, hue: "blue" },
        h.second,
      ),
    ).rejects.toThrow();
    expect(h.broadcastAgentColor).not.toHaveBeenCalled();
    expect((await userSettingsStore.readUserSettingsFile(h.stateDirectory())).source).toBe(
      "default",
    );
  });
  it("persists locally, omits keys from every settings result, preserves renderer saves, and clears with null or reset", async () => {
    const h = await harness();
    const [agent] = agentTokens("workspace-a");
    const [other] = agentTokens("workspace-b");
    const change = { workspaceId: "workspace-a", group: agent!.group, hue: "blue" } as const;
    await h.invoke(settingsOperations.setAgentColor.channel, change);
    expect(h.broadcastAgentColor.mock.calls.map(([event]) => event)).toEqual([
      change,
      { ...change, workspaceId: "workspace-b", group: other!.group },
    ]);
    expect(h.broadcastUserSettings).toHaveBeenCalledWith(
      expect.objectContaining({ source: "stored" }),
    );
    const stored = await userSettingsStore.readUserSettingsFile(h.stateDirectory());
    expect(Object.values(stored.settings.appearance.agentColors ?? {})).toEqual(["blue"]);
    for (const channel of [
      settingsOperations.getUserSettings.channel,
      settingsOperations.reloadUserSettings.channel,
    ]) {
      const result = await h.invoke(channel);
      expect(JSON.stringify(result)).not.toContain("agentColors");
    }
    const settings = {
      ...DEFAULT_USER_SETTINGS,
      editor: { ...DEFAULT_USER_SETTINGS.editor, fontSize: 16 },
    };
    const saved = await h.invoke(settingsOperations.setUserSettings.channel, {
      settings,
      base: DEFAULT_USER_SETTINGS,
    });
    expect(JSON.stringify(saved)).not.toContain("agentColors");
    expect(
      (await userSettingsStore.readUserSettingsFile(h.stateDirectory())).settings.appearance
        .agentColors,
    ).toEqual(stored.settings.appearance.agentColors);
    for (const [result] of h.broadcastUserSettings.mock.calls)
      expect(JSON.stringify(result)).not.toContain("agentColors");
    expect(h.scanWorkspace).not.toHaveBeenCalled();
    await h.invoke(settingsOperations.setAgentColor.channel, { ...change, hue: null });
    expect(
      (await userSettingsStore.readUserSettingsFile(h.stateDirectory())).settings.appearance
        .agentColors,
    ).toEqual({});
    expect(h.broadcastAgentColor).toHaveBeenCalledWith({ ...change, hue: null });
    await h.invoke(settingsOperations.setAgentColor.channel, change);
    await h.invoke(settingsOperations.resetUserSettings.channel);
    expect(
      (await userSettingsStore.readUserSettingsFile(h.stateDirectory())).settings.appearance
        .agentColors,
    ).toBeUndefined();
    expect(h.broadcastAgentColor).toHaveBeenLastCalledWith({
      ...change,
      workspaceId: "workspace-b",
      group: other!.group,
      hue: null,
    });
  });
  it("never discloses rejected stored keys through ignored-setting paths", async () => {
    const h = await harness();
    await writeFile(
      join(h.stateDirectory(), userSettingsStore.USER_SETTINGS_FILE),
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        appearance: {
          ...DEFAULT_USER_SETTINGS.appearance,
          agentColors: { "private-account-and-server": "olive" },
        },
      }),
    );
    const result = await h.reload();
    expect(JSON.stringify(result)).not.toContain("private-account-and-server");
    expect(JSON.stringify(h.broadcastUserSettings.mock.calls)).not.toContain(
      "private-account-and-server",
    );
  });
});
