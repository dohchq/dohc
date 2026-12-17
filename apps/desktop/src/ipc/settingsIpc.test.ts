import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHistoryPresentationRequest } from "../workspaces/actorPresentation";
import { createSettingsIpc } from "./settingsIpc";
import { settingsOperations } from "./settingsOperations";
import { registerOperations } from "./operationTable";
import { OPERATION_TABLES } from "./operationTables";
import {
  DEFAULT_USER_SETTINGS,
  type DesktopUserSettings,
  type ThemeMode,
} from "../settings/userSettings";
import * as userSettingsStore from "../settings/userSettingsStore";
import * as workspaceSettingsFile from "../workspaces/workspaceSettingsFile";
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
const settingsPayload = { settings: DEFAULT_USER_SETTINGS, base: DEFAULT_USER_SETTINGS };
const workspacePayload = { workspaceId: "workspace-a" };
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
  [settingsOperations.openUserSettingsFile.channel, undefined],
  [settingsOperations.openWorkspaceSettingsFile.channel, workspacePayload],
  [settingsOperations.getWorkspaceSettings.channel, workspacePayload],
  [
    settingsOperations.setWorkspaceSettings.channel,
    { workspaceId: "workspace-a", patch: { privacy: { confirmExternalLinks: true } } },
  ],
] as const;
const workspaceRequests = [
  [settingsOperations.getWorkspaceSettings.channel, workspacePayload],
  [
    settingsOperations.setWorkspaceSettings.channel,
    { workspaceId: "workspace-a", patch: { privacy: { confirmExternalLinks: true } } },
  ],
] as const;
const requests = settingsRequests;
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
    for (const [channel, payload] of requests)
      await expect(h.invoke(channel, payload, h.first, false)).rejects.toThrow("untrusted");
    for (const port of [reads, writes, workspaceReads, h.openPath])
      expect(port).not.toHaveBeenCalled();
    expect(h.effects).toEqual([]);
    expect(h.refreshDispatchTray).not.toHaveBeenCalled();
    expect(h.scanWorkspace).not.toHaveBeenCalled();
  });

  it("rejects malformed writes and workspace payloads before file access", async () => {
    const h = await harness();
    const writes = vi.spyOn(userSettingsStore, "writeUserSettingsFile");
    const workspaceReads = vi.spyOn(workspaceSettingsFile, "readWorkspaceSettingsFile");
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
    for (const port of [writes, workspaceReads]) expect(port).not.toHaveBeenCalled();
    expect(h.effects).toEqual([]);
  });

  it("serializes settings saves and menu zoom on the shared user queue", async () => {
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
      pending.push(next, zoom);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(h.effects).toEqual([]);
      expect(h.preferredName()).toBe("Before");
      expect(h.refreshDispatchTray).not.toHaveBeenCalled();
      release.resolve();
      await expect(first).resolves.toEqual({ settings: firstSettings, source: "stored" });
      await expect(next).resolves.toEqual({ settings: nextSettings, source: "stored" });
      await expect(zoom).resolves.toMatchObject({ settings: { appearance: { zoomLevel: -1 } } });
      // The zoom step reads the file the save before it wrote.
      expect(writes.mock.calls.map(([, settings]) => settings.appearance.zoomLevel)).toEqual([
        1, -2,
      ]);
      expect(h.setCachedNames.mock.calls).toEqual([
        ["First", []],
        ["Next", []],
        ["Next", []],
      ]);
      expect(h.applyZoomLevelToWindows.mock.calls).toEqual([[1], [-2], [-1]]);
      expect(h.applyThemeMode.mock.calls).toEqual([["dark"], ["light"], ["light"]]);
      await expect(userSettingsStore.readUserSettingsFile(h.stateDirectory())).resolves.toEqual({
        settings: { ...nextSettings, appearance: { ...nextSettings.appearance, zoomLevel: -1 } },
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
    await expect(
      h.invoke(settingsOperations.setUserSettings.channel, {
        settings: named,
        base: DEFAULT_USER_SETTINGS,
      }),
    ).resolves.toEqual({
      settings: named,
      source: "stored",
    });
    expect(h.preferredName()).toBe("Sam");
  });
});

describe("registered workspace settings", () => {
  it("the getWorkspaceSettings row keeps its exact foreign-workspace refusal", async () => {
    const message = "Workspace settings read stopped because this window changed workspaces.";
    const row = Object.assign({}, ...OPERATION_TABLES).getWorkspaceSettings;
    expect(row).toMatchObject({
      scope: "workspace",
      guard: "active-workspace",
      inactiveMessage: message,
    });
    const h = await harness();
    await expect(h.invoke(row.channel, workspacePayload, h.second)).rejects.toThrow(
      new Error(message),
    );
  });

  it("denies a workspace settings read from a renderer until its open admits it", async () => {
    const h = await harness();
    const fresh = sender(3);
    dispose.unshift(() => h.sessions.retireAfterCrash(fresh));
    const reads = vi.spyOn(workspaceSettingsFile, "readWorkspaceSettingsFile");
    await expect(
      h.invoke(settingsOperations.getWorkspaceSettings.channel, workspacePayload, fresh),
    ).rejects.toThrow("Workspace settings read stopped because this window changed workspaces.");
    expect(reads).not.toHaveBeenCalled();
    await h.open(fresh, "workspace-a");
    await expect(
      h.invoke(settingsOperations.getWorkspaceSettings.channel, workspacePayload, fresh),
    ).resolves.toEqual({ settings: DEFAULT_WORKSPACE_SETTINGS, source: "default" });
  });

  it("refuses setWorkspaceSettings in a shared view", async () => {
    const h = await harness();
    const save = vi.spyOn(workspaceSettingsFile, "saveWorkspaceSettingsFile");
    const entry = h.entries.get("workspace-a")!;
    (entry as { shareView?: unknown }).shareView = { shareId: "share-1" };
    await expect(
      h.invoke(settingsOperations.setWorkspaceSettings.channel, {
        workspaceId: "workspace-a",
        patch: { privacy: { confirmExternalLinks: true } },
      }),
    ).rejects.toThrow("Workspace settings cannot be changed in a shared view.");
    expect(save).not.toHaveBeenCalled();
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
  it("persists locally, omits keys from every settings result, preserves renderer saves, and clears with null", async () => {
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
