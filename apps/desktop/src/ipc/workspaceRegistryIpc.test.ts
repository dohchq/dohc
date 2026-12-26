import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { defaultWorkspaceMode } from "@dohc/workspace-core";
import { CHANNELS } from "./channels";
import { isCloudSyncFolderCancelled } from "./errorWords";
import { type WorkspaceSummary } from "./bridgeContract";
import {
  createWorkspaceRootApproval,
  freeFolder,
  registerWorkspaceRegistryIpcHandlers,
} from "./workspaceRegistryIpc";
import type { Computer } from "../workspaces/syncHistory";
import { createTestScratch } from "../workspaces/testTemp";

type Event = { trusted: boolean };

async function registryHarness(confirmNewWorkspaceFolder?: () => Promise<boolean>) {
  const home = await createTestScratch("registry-ipc-");
  const roots = createWorkspaceRootApproval(() => home);
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const summaries: WorkspaceSummary[] = [];
  const steps: string[] = [];
  const createFolder = vi.fn(
    async ({
      homeDir,
      stateDir,
      computer,
      newFolderOnly: _newFolderOnly,
      ...input
    }: {
      rootPath: string;
      homeDir: string;
      stateDir: string;
      kind: "personal" | "shared";
      computer: Computer;
      newFolderOnly?: boolean;
    }) => {
      steps.push("create");
      expect(homeDir).toBe(home);
      expect(stateDir).toBe("dohc-state");
      expect(computer, "a new workspace runs its schedules on this computer").toEqual({
        installId: "install-here",
        label: "This Mac",
      });
      return { workspaceId: "workspace", ...input, mode: defaultWorkspaceMode(input.kind) };
    },
  );
  const register = vi.fn((summary: WorkspaceSummary) => {
    steps.push("register");
    summaries.push(summary);
  });
  const refresh = vi.fn(() => {
    steps.push("refresh");
  });
  const pick = vi.fn(async () => ({ canceled: false, filePaths: [join(home, "picked")] }));
  const forget = vi.fn(async (_workspaceId: string) => {
    steps.push("forget");
  });
  const reveal = vi.fn((_path: string) => {
    steps.push("reveal");
  });
  const forgetAccessSaved = vi.fn(async (_workspaceId: string) => {
    steps.push("forget-access-saved");
  });
  registerWorkspaceRegistryIpcHandlers<Event>({
    registerHandler: (channel, handler) => {
      expect(handlers.has(channel)).toBe(false);
      handlers.set(channel, handler);
    },
    assertTrustedSender: (event) => {
      if (!event.trusted) throw new Error("untrusted");
    },
    app: { isPackaged: false },
    dialog: { showOpenDialog: pick },
    ...(confirmNewWorkspaceFolder ? { confirmNewWorkspaceFolder } : {}),
    roots,
    effectiveHome: () => home,
    stateDir: () => "dohc-state",
    workspaceSummaries: () => summaries,
    prioritizePreferredWorkspace: (rows) => [...rows].reverse(),
    createWorkspaceFolder: createFolder,
    registerPhysicalWorkspace: register,
    thisComputer: () => ({ installId: "install-here", label: "This Mac" }),
    forgetWorkspace: forget,
    showItemInFolder: reveal,
    forgetAccessSaved,
    openWorkspaceWindow: async () => undefined,
    openWorkspaceManager: () => undefined,
    closeWindowOf: () => undefined,
    forgottenShareViews: {
      reopen: async (workspace, register) => {
        register(workspace);
        return workspace;
      },
    },
    refreshNativeWorkspaceSurfaces: refresh,
    desktopMarks: {
      mark: () => {
        steps.push("mark");
      },
      measureSince: () => {
        steps.push("measure");
      },
    },
  });
  const invoke = async (channel: string, payload?: unknown, trusted = true) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing ${channel}`);
    return handler({ trusted }, payload);
  };
  return { home, roots, createFolder, pick, steps, invoke };
}

describe("registered workspace registry handlers", () => {
  it("rejects untrusted senders on every registry channel before work", async () => {
    const h = await registryHarness();
    for (const channel of [
      CHANNELS.pickWorkspaceRoot,
      CHANNELS.getWorkspaceRegistry,
      CHANNELS.getDefaultWorkspaceRoot,
      CHANNELS.getDefaultShareRoot,
      CHANNELS.createLocalWorkspace,
      CHANNELS.attachWorkspaceFolder,
      CHANNELS.forgetWorkspace,
      CHANNELS.openWorkspaceWindow,
      CHANNELS.openWorkspaceManager,
      CHANNELS.closeThisWindow,
      CHANNELS.revealWorkspaceFolder,
    ])
      await expect(h.invoke(channel, null, false)).rejects.toThrow("untrusted");
    expect(h.pick).not.toHaveBeenCalled();
    expect(h.createFolder).not.toHaveBeenCalled();
  });

  it("finds no free folder for a segment that would leave its base", async () => {
    const base = await createTestScratch("free-folder-");
    expect(await freeFolder(base, "Community")).toBe(`${base}/Community`);
    for (const segment of ["../outside", "..", "a/b", ""]) {
      expect(await freeFolder(base, segment), segment).toBeNull();
    }
  });

  it("shares exact root approval with later consumers and refuses sibling spellings", async () => {
    const h = await registryHarness();
    const root = (await h.invoke(CHANNELS.getDefaultWorkspaceRoot)) as string;
    const child = join(root, "project");
    await expect(
      h.invoke(CHANNELS.createLocalWorkspace, { rootPath: child, kind: "shared" }),
    ).resolves.toMatchObject({ kind: "shared", rootPath: h.roots.usableRoot(child) });
    expect(h.steps).toEqual(["mark", "create", "measure", "register", "refresh"]);
    expect(() => h.roots.usableRoot(`${root}-unapproved`)).toThrow("chosen through dohc");
    await expect(
      h.invoke(CHANNELS.attachWorkspaceFolder, { rootPath: join(h.home, "unapproved") }),
    ).rejects.toThrow("chosen through dohc");
    expect(h.createFolder).toHaveBeenCalledOnce();
  });
});

describe("pickWorkspaceRoot confirmation", () => {
  it("checks the final destination before createLocalWorkspace writes anything", async () => {
    const confirmNewWorkspaceFolder = vi.fn(async () => false);
    const h = await registryHarness(confirmNewWorkspaceFolder);
    const defaultRoot = join(h.home, "dohc");
    h.roots.approveRoot(defaultRoot);
    const target = join(defaultRoot, "Personal");
    let caught: unknown;
    try {
      await h.invoke(CHANNELS.createLocalWorkspace, { rootPath: target, kind: "personal" });
    } catch (error) {
      caught = error;
    }
    expect(isCloudSyncFolderCancelled(caught)).toBe(true);
    expect(confirmNewWorkspaceFolder).toHaveBeenCalledTimes(1);
    expect(h.createFolder).not.toHaveBeenCalled();
  });
});
