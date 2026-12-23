import { describe, expect, it, vi } from "vitest";
import { realpathSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { CHANNELS } from "./channels";
import type { WorkspaceSummary } from "./bridgeContract";
import {
  createWorkspaceRootApproval,
  registerWorkspaceRegistryIpcHandlers,
} from "./workspaceRegistryIpc";
import {
  canonicalWorkspaceRoot,
  createWorkspaceFolderWithFreshness,
  movableWorkspaceFolder,
  type CreatedWorkspace,
} from "../workspaces/createWorkspaceFolder";
import { createEndedCopies } from "../workspaces/endedCopy";
import { createForgottenShareViews } from "../workspaces/forgottenShareViews";
import {
  createPhysicalWorkspaceRemoval,
  createWorkspaceForget,
} from "../workspaces/physicalWorkspaceRemoval";
import {
  createRegistryStore,
  type RegistryEntry,
  type ShareViewIdentity,
} from "../workspaces/registryStore";
import { createTestScratch } from "../workspaces/testTemp";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import { workspaceSummariesFrom } from "../workspaces/workspaceSummaryProjection";

type Event = { trusted: boolean };
const computer = { installId: "install-here", label: "This Mac" };
const grantedSelector = { paths: ["itinerary.md"], versionId: null, access: "edit" as const };
const receivedIdentity = {
  receivedSource: `share-source:v1:${"b".repeat(64)}`,
  grantId: "grant",
  generation: 3,
};
const opened: ShareViewIdentity = {
  shareId: "share-1",
  granterUserId: "user-alex",
  granterEmail: "alex@example.com",
  sharerName: "Alex",
  subjectName: "Trip",
  genericChatWritable: true,
  grantedSelector,
  receivedIdentity,
  relayUrl: "https://relay.example.test",
  recipientUserId: "user-sam",
};

async function shareFolder(
  home: string,
  name: string,
  workspaceId: string,
): Promise<CreatedWorkspace> {
  const folder = join(home, name);
  await mkdir(folder);
  const { workspace } = await createWorkspaceFolderWithFreshness({
    rootPath: folder,
    homeDir: home,
    stateDir: await createTestScratch("forgotten-share-state-"),
    computer,
    kind: "personal",
    workspaceId,
  });
  await mkdir(join(folder, ".dohc", "engine"), { recursive: true });
  await writeFile(join(folder, ".dohc", "engine", "store.db"), "engine");
  await writeFile(join(folder, "itinerary.md"), "# Day 1\n");
  return workspace;
}

async function folderContents(root: string): Promise<Record<string, string | null>> {
  const contents: Record<string, string | null> = {};
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    const path = name.split(sep).join("/");
    if (path === ".dohc/engine" || path.startsWith(".dohc/engine/")) continue;
    const full = join(root, name);
    const stats = await stat(full);
    contents[path] = stats.isDirectory()
      ? null
      : `${stats.mtimeMs} ${await readFile(full, "utf8")}`;
  }
  return contents;
}

async function harness(home: string) {
  const profile = join(home, "profile");
  const profileFile = join(profile, "forgotten-share-views.json");
  const registry = createRegistryStore(join(home, "dohc-workspaces.json"));
  const findWorkspace = (workspaceId: string) => registry.find(workspaceId);
  const owner = createWorkspaceAuthorityOwner<RegistryEntry, object>({
    findWorkspace,
    canonicalizeRoot: (rootPath) => realpathSync.native(rootPath),
    createState: () => ({}),
  });
  const forgottenShareViews = createForgottenShareViews({ file: profileFile });
  // Leaves the row and the files as they are when dohc stops there.
  const stops: { at: "before the move" | "after the move" | null } = { at: null };
  const removePhysicalWorkspace = createPhysicalWorkspaceRemoval<RegistryEntry>({
    retireBinding: (binding, retirement) => owner.retireBinding(binding, retirement),
    findWorkspace,
    removeWorkspace: (workspaceId) => {
      if (stops.at === "after the move") throw new Error("dohc stopped");
      registry.remove(workspaceId);
    },
    removeDrafts: async () => undefined,
    onError: () => undefined,
  });
  const forgetWorkspace = createWorkspaceForget({
    currentBinding: (workspaceId) => owner.currentBinding(workspaceId),
    findWorkspace,
    removePhysicalWorkspace,
    forgottenShareViews,
    shareStanding: async () => "removed",
    removeSecrets: async () => undefined,
    clearNotices: () => undefined,
    notifyRenderer: () => undefined,
  });
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const stateDir = await createTestScratch("forgotten-share-state-");
  const bin = await createTestScratch("forgotten-share-bin-");
  const endedCopies = createEndedCopies({
    findWorkspace,
    listWorkspaces: () => registry.list(),
    shareStanding: async () => "removed",
    folderIdentity: (workspace) =>
      movableWorkspaceFolder({ ...workspace, homeDir: home, stateDir }),
    isInside: async () => false,
    unsentFiles: async () => ({ paths: [], recovery: [], complete: true }),
    hasTyping: async () => false,
    hasSecrets: async () => false,
    removeSecrets: async () => undefined,
    setShareView: async (workspaceId, view) => {
      if (stops.at === "before the move" && !view.detached) throw new Error("dohc stopped");
      registry.setShareView(workspaceId, view);
    },
    currentBinding: (workspaceId) => owner.currentBinding(workspaceId),
    removePhysicalWorkspace,
    forgottenShareViews,
    trashItem: async (path) => {
      if (stops.at === "before the move") throw new Error("dohc stopped");
      await rename(path, join(bin, basename(path)));
    },
    removed: () => undefined,
    logError: () => undefined,
  });
  const end = async (action: "trash" | "keep", copyId: string) => {
    const preview = await endedCopies.preview({ copyId });
    if (!preview.ok) return preview;
    return endedCopies[action]({ copyId, previewToken: preview.previewToken });
  };
  const stopped = async (
    action: "trash" | "keep",
    at: "before the move" | "after the move",
    copyId: string,
  ) => {
    stops.at = at;
    await end(action, copyId);
    stops.at = null;
    expect(registry.find(copyId)?.shareView?.detached).toBe(action);
  };
  let picked = home;
  registerWorkspaceRegistryIpcHandlers<Event>({
    registerHandler: (channel, handler) => {
      handlers.set(channel, handler);
    },
    assertTrustedSender: () => undefined,
    app: { isPackaged: false },
    dialog: { showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [picked] })) },
    roots: createWorkspaceRootApproval(() => home),
    effectiveHome: () => home,
    stateDir: () => stateDir,
    workspaceSummaries: () => workspaceSummariesFrom(registry.list()),
    prioritizePreferredWorkspace: (rows) => rows,
    createWorkspaceFolder: createWorkspaceFolderWithFreshness,
    thisComputer: () => computer,
    forgetWorkspace: (workspaceId) =>
      endedCopies.removeFromList(workspaceId, () => forgetWorkspace(workspaceId)),
    showItemInFolder: () => undefined,
    forgetAccessSaved: async () => undefined,
    openWorkspaceWindow: async () => undefined,
    openWorkspaceManager: () => undefined,
    closeWindowOf: () => undefined,
    registerPhysicalWorkspace: (workspace) => {
      registry.register(workspace);
    },
    forgottenShareViews,
    refreshNativeWorkspaceSurfaces: () => undefined,
    desktopMarks: { mark: () => undefined, measureSince: () => undefined },
  });
  const invoke = (channel: string, payload?: unknown) =>
    handlers.get(channel)!({ trusted: true }, payload);
  const openFolder = async (folder: string) => {
    picked = folder;
    const rootPath = (await invoke(CHANNELS.pickWorkspaceRoot)) as string;
    return (await invoke(CHANNELS.attachWorkspaceFolder, { rootPath })) as WorkspaceSummary;
  };
  const forget = (workspaceId: string) => invoke(CHANNELS.forgetWorkspace, { workspaceId });
  const records = async () => {
    const text = await readFile(profileFile, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return '{"forgotten":[]}';
      throw error;
    });
    return (JSON.parse(text) as { forgotten: Array<Record<string, unknown>> }).forgotten;
  };
  return { registry, profileFile, openFolder, forget, records, bin, end, stopped, endedCopies };
}

async function forgottenShare(prefix: string, shareView: ShareViewIdentity = opened) {
  const home = await createTestScratch(prefix);
  const share = await shareFolder(home, "trip-from-alex", "ws-share-view");
  const h = await harness(home);
  h.registry.register({ ...share, shareView });
  return { home, share, h };
}

const reopened = (shareView: Partial<ShareViewIdentity> = {}): ShareViewIdentity => ({
  shareId: "share-1",
  granterUserId: "user-alex",
  granterEmail: null,
  subjectName: null,
  sharerName: null,
  genericChatWritable: false,
  grantedSelector,
  receivedIdentity,
  relayUrl: "https://relay.example.test",
  recipientUserId: "user-sam",
  unsavedPaths: null,
  ...shareView,
});

describe("Open folder on a forgotten share's folder", () => {
  it("creates or changes no file in the folder outside .dohc/engine", async () => {
    const { share, h } = await forgottenShare("forgotten-share-untouched-");
    const before = await folderContents(share.rootPath);
    await h.forget("ws-share-view");
    await h.openFolder(share.rootPath);
    expect(h.registry.find("ws-share-view")?.shareView).toEqual(reopened());
    expect(await folderContents(share.rootPath)).toEqual(before);
  });

  it("refuses a whole copy of the folder while the share is registered", async () => {
    const { home, share, h } = await forgottenShare("forgotten-share-whole-copy-");
    await h.forget("ws-share-view");
    const copy = join(home, "trip-copy");
    await cp(share.rootPath, copy, { recursive: true });
    await h.openFolder(share.rootPath);
    await expect(h.openFolder(copy)).rejects.toThrow(
      "carries the identity of an already attached workspace (ws-share-view)",
    );
    expect(h.registry.list().map((entry) => entry.rootPath)).toEqual([
      canonicalWorkspaceRoot(share.rootPath),
    ]);
  });
});

describe("a copy whose share ended", () => {
  const ended = { ...opened, ended: true };

  it("comes back from the trash as the same ended copy", async () => {
    const { share, h } = await forgottenShare("ended-copy-trash-", ended);
    const before = await folderContents(share.rootPath);
    expect(await h.end("trash", "ws-share-view")).toMatchObject({ ok: true });
    expect(h.registry.list()).toEqual([]);
    await expect(stat(share.rootPath)).rejects.toMatchObject({ code: "ENOENT" });

    await rename(join(h.bin, "trip-from-alex"), share.rootPath);
    expect(await folderContents(share.rootPath)).toEqual(before);
    await h.openFolder(share.rootPath);
    expect(h.registry.find("ws-share-view")?.shareView).toEqual(reopened({ ended: true }));
  });

  it("keeps its files with no way back into the share, even after it was removed once before", async () => {
    const { share, h } = await forgottenShare("ended-copy-keep-", ended);
    await h.forget("ws-share-view");
    await h.openFolder(share.rootPath);
    expect(await h.end("keep", "ws-share-view")).toMatchObject({ ok: true });
    expect(h.registry.list()).toEqual([]);
    expect(await h.records()).toEqual([]);
    expect(await readdir(share.rootPath)).toEqual(["itinerary.md"]);

    const own = await h.openFolder(share.rootPath);
    expect(own.workspaceId).not.toBe("ws-share-view");
    expect(h.registry.find(own.workspaceId)?.shareView).toBeUndefined();
    expect(await readFile(join(share.rootPath, "itinerary.md"), "utf8")).toBe("# Day 1\n");
  });

  it("comes back as the share when dohc stopped before the trash and its drive was away", async () => {
    const { home, share, h } = await forgottenShare("ended-copy-stopped-early-", ended);
    // A record from an earlier Forget names another folder.
    await h.forget("ws-share-view");
    const [stale] = await h.records();
    await h.openFolder(share.rootPath);
    await writeFile(
      h.profileFile,
      JSON.stringify({ version: 1, forgotten: [{ ...stale, folder: "other" }] }),
    );
    await h.stopped("trash", "before the move", "ws-share-view");
    const away = join(home, "away");
    await rename(share.rootPath, away);
    await h.endedCopies.restoreInterrupted();
    await h.forget("ws-share-view");
    expect(h.registry.list()).toEqual([]);

    await rename(away, share.rootPath);
    await h.openFolder(share.rootPath);
    expect(h.registry.find("ws-share-view")?.shareView).toEqual(reopened({ ended: true }));
  });

  it("comes back as the share when dohc stopped after the trash and another folder took its place", async () => {
    const { home, share, h } = await forgottenShare("ended-copy-stopped-trash-", ended);
    await h.stopped("trash", "after the move", "ws-share-view");
    await mkdir(share.rootPath);
    await h.endedCopies.restoreInterrupted();
    await h.forget("ws-share-view");
    expect(h.registry.list()).toEqual([]);

    await rename(share.rootPath, join(home, "other"));
    await rename(join(h.bin, "trip-from-alex"), share.rootPath);
    await h.openFolder(share.rootPath);
    expect(h.registry.find("ws-share-view")?.shareView).toEqual(reopened({ ended: true }));
  });

  it.each([
    ["before the move", false],
    ["after the move", false],
    ["after the move", true],
  ] as const)(
    "has no way back into the share when dohc stopped %s of kept files (.dohc back first: %s)",
    async (at, backFirst) => {
      const { share, h } = await forgottenShare("ended-copy-stopped-keep-", ended);
      await h.stopped("keep", at, "ws-share-view");
      const back = () => rename(join(h.bin, ".dohc"), join(share.rootPath, ".dohc"));
      if (backFirst) await back();
      await h.endedCopies.restoreInterrupted();
      await h.forget("ws-share-view");
      expect(h.registry.list()).toEqual([]);
      expect(await h.records()).toEqual([]);

      if (at === "after the move" && !backFirst) await back();
      const own = await h.openFolder(share.rootPath);
      expect(h.registry.find(own.workspaceId)?.shareView).toBeUndefined();
    },
  );

  it("leaves a folder that took the copy's place", async () => {
    const { home, share, h } = await forgottenShare("ended-copy-replaced-", ended);
    await rename(share.rootPath, join(home, "moved-away"));
    await mkdir(share.rootPath);
    await writeFile(join(share.rootPath, "other.md"), "other");
    for (const action of ["trash", "keep"] as const)
      expect(await h.end(action, "ws-share-view")).toMatchObject({ ok: false, code: "folder" });
    expect(await readdir(share.rootPath)).toEqual(["other.md"]);
    expect(await readdir(h.bin)).toEqual([]);
  });
});
