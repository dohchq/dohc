import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsIpc } from "./settingsIpc";
import { settingsOperations } from "./settingsOperations";
import { registerOperations } from "./operationTable";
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
});

describe("registered workspace settings", () => {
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

describe("personal agent colour IPC", () => {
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
