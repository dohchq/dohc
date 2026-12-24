import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsIpc } from "./settingsIpc";
import { settingsOperations } from "./settingsOperations";
import { registerOperations } from "./operationTable";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import * as userSettingsStore from "../settings/userSettingsStore";
import * as workspaceSettingsFile from "../workspaces/workspaceSettingsFile";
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

const DOCUMENT = "123e4567-e89b-42d3-a456-426614174001";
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
type Event = { sender: Sender };
type Operation = ExactRendererWorkspaceOperation<
  PhysicalWorkspace<RegistryEntry>,
  object,
  RendererWorkspaceSession<Sender>
>;

async function harness() {
  const stateDirectory = await createTestScratch("settings-ipc-user-");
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
  const first = sender(1);
  const workspace = await authorities.withOperation(
    "workspace-a",
    (operation) => operation.workspace,
  );
  await sessions.open(first, workspace, DOCUMENT);
  const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
    Sender,
    PhysicalWorkspace<RegistryEntry>,
    object,
    RendererWorkspaceSession<Sender>
  >({
    currentSession: (value) => sessions.current(value),
    withPhysicalOperation: (id, work) => authorities.withOperation(id, work),
  });
  const broadcastUserSettings = vi.fn();
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const capability = createSettingsIpc<Sender, Event, Operation>({
    stateDir: () => stateDirectory,
    setCachedNames: () => undefined,
    applyZoomLevelToWindows: () => undefined,
    applyThemeMode: () => undefined,
    setSpellCheckerEnabled: () => undefined,
    refreshDispatchTray: async () => undefined,
    openDispatchWorkspaces: () => [...entries.values()],
    chatDispatchService: { scanWorkspace: async () => undefined },
    withRendererWorkspaceOperation,
    broadcastUserSettings,
    broadcastAgentColor: () => undefined,
    notifyRenderer: () => undefined,
    openPath: async () => "",
    publishRunners: () => undefined,
    knownWorkspaceIds: () => [...entries.keys()],
  });
  registerOperations<typeof settingsOperations, Event, Operation>(
    {
      handle: (channel, handler) => {
        if (handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
        handlers.set(channel, handler);
      },
      assertTrustedSender: () => undefined,
      withActiveWorkspace: (event, id, message, work) =>
        withRendererWorkspaceOperation(event.sender, id, message, work),
    },
    settingsOperations,
    capability,
  );
  dispose.push(async () => {
    await sessions.retireAfterCrash(first);
    await authorities.close();
  });
  return {
    entries,
    broadcastUserSettings,
    reload: capability.reloadUserSettings,
    stateDirectory: () => stateDirectory,
    invoke: async (channel: string, payload?: unknown) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler({ sender: first }, payload);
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

describe("registered workspace settings", () => {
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
