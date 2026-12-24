import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newCanvas } from "@dohc/workspace-contracts/canvas";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudSyncFolderCancelledError } from "../workspaces/cloudSyncFolder";
import type { CreatedWorkspace } from "../workspaces/createWorkspaceFolder";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { SyncHistory } from "../workspaces/syncHistory";
import { createTestScratch } from "../workspaces/testTemp";
import { registerWorkspaceCopyIpc, type WorkspaceCopyIpcDependencies } from "./workspaceCopyIpc";
import { workspaceCopyOperations } from "./workspaceCopyOperations";

const engine = vi.hoisted(() => ({
  index: vi.fn(async () => undefined),
  startCollection: vi.fn(async () => undefined),
  createRoom: vi.fn(async () => "room"),
  makeReference: vi.fn(async () => null),
  close: vi.fn(async () => undefined),
}));
vi.mock("../workspaces/unlistedWorkspaceEngine", () => ({
  openUnlistedWorkspaceEngine: () => engine,
}));

let scratch: string;
let root: string;
let entry: RegistryEntry;
let history: SyncHistory;
let version: string | null;
let agentRun: boolean;
let confirmed: boolean;
let sessions: EngineWorkspaceSessions | null;
let roots: string[];
const approved = new Set<string>();
const register = vi.fn();
const release = vi.fn();
const holdNotes = vi.fn(async () => release);
const createFolder = vi.fn(async (rootPath: string) => {
  await mkdir(join(rootPath, ".dohc"), { recursive: true });
  const workspace: CreatedWorkspace = {
    workspaceId: "copied",
    rootPath,
    kind: "personal",
    mode: "local-only" as CreatedWorkspace["mode"],
  };
  return { workspace, fresh: { folder: "id" } };
});
let handlers: Map<string, (event: null, payload: unknown) => Promise<unknown>>;

const preview = () =>
  handlers.get(workspaceCopyOperations.previewWorkspaceCopy.channel)!(null, {
    workspaceId: "ws",
  });
const copy = (destination: string) =>
  handlers.get(workspaceCopyOperations.copyWorkspace.channel)!(null, {
    workspaceId: "ws",
    destination,
  });

beforeEach(async () => {
  vi.clearAllMocks();
  approved.clear();
  handlers = new Map();
  scratch = (await createTestScratch("dohc-copy-ipc-")).replaceAll("\\", "/");
  root = `${scratch}/work/Studio`;
  await mkdir(join(root, "notes"), { recursive: true });
  await mkdir(join(scratch, "home"));
  await writeFile(join(root, "notes/a.md"), "# A\n");
  await writeFile(join(root, ".env"), "KEY=1\n");
  entry = { workspaceId: "ws", rootPath: root, kind: "personal" } as RegistryEntry;
  history = "synced";
  version = "main";
  agentRun = false;
  confirmed = true;
  sessions = {} as EngineWorkspaceSessions;
  roots = [root];
  const dependencies: WorkspaceCopyIpcDependencies<null> = {
    findWorkspace: () => entry,
    readSyncHistory: async () => history,
    hasAgentRun: () => agentRun,
    activeVersion: async () => version,
    holdNotes,
    resolveReference: async () => null,
    collections: () => ({ notMoved: async () => new Set(), kept: async () => null }),
    openCollectionStore: vi.fn(),
    workspaceRoots: () => roots,
    defaultRoot: () => join(scratch, "home"),
    roots: {
      approveRoot: (path) => void approved.add(path),
      usableRoot: (path) => {
        if (!approved.has(path)) throw new Error("Workspace root must be chosen through dohc.");
        return path;
      },
    },
    confirmNewWorkspaceFolder: async () => confirmed,
    createFolder,
    folderIdentity: async () => "id",
    engineSessions: () => sessions,
    reserve: (workspace) => ({
      register: () => void register(workspace),
      release: async () => undefined,
    }),
  };
  registerWorkspaceCopyIpc<null, { workspace: RegistryEntry; signal: AbortSignal }>(
    {
      handle: (channel, handler) => void handlers.set(channel, handler),
      assertTrustedSender: () => undefined,
      withActiveWorkspace: async (_event, _id, _message, work) =>
        await work({ workspace: entry, signal: new AbortController().signal }),
    },
    dependencies,
  );
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("who can copy", () => {
  it.each<[string, () => void, RegExp]>([
    [
      "a received share",
      () => (entry = { ...entry, shareView: { kind: "share" } } as unknown as RegistryEntry),
      /Only the owner/,
    ],
    [
      "a first sync that hasn't finished",
      () => (entry = { ...entry, joinBootstrapPending: true } as RegistryEntry),
      /hasn't finished its first sync/,
    ],
    ["a workspace that never synced", () => (history = "never-synced"), /has never synced/],
    ["a folder with no sync record", () => (history = "absent"), /has never synced/],
    ["a working agent", () => (agentRun = true), /An agent is working/],
    [
      "another version",
      () => (version = "draft"),
      /switch to Main, or run dohc version switch main/,
    ],
    ["an engine that isn't running", () => (version = null), /Restart dohc/],
  ])("refuses %s before anything is made", async (_name, arrange, message) => {
    arrange();
    await expect(preview()).rejects.toThrow(message);
    approved.add(`${scratch}/work/new`);
    await expect(copy(`${scratch}/work/new`)).rejects.toThrow(message);
    expect(createFolder).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("takes a sync record dohc can't read as one that may have synced", async () => {
    history = "unknown";
    await expect(preview()).resolves.toMatchObject({ files: 1 });
  });
});

describe("the suggested folder", () => {
  it("is an unused one beside the old folder, with what stays named", async () => {
    await mkdir(join(scratch, "work/Studio copy"));
    await writeFile(join(scratch, "work/Studio copy/kept.txt"), "x");
    await expect(preview()).resolves.toMatchObject({
      destination: `${scratch}/work/Studio copy 2`,
      files: 1,
      leftOut: { secrets: { count: 1, names: [".env"] } },
    });
  });

  it("moves to dohc's own place inside another workspace, and is none when neither works", async () => {
    roots = [root, `${scratch}/work`];
    const { destination } = (await preview()) as { destination: string };
    expect(destination.replaceAll("\\", "/")).toBe(`${scratch}/home/Studio copy`);
    roots = [root, scratch];
    await expect(preview()).resolves.toMatchObject({ destination: null });
  });
});

it("counts only what will come along", async () => {
  const id = (n: number) => `${n}b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11`;
  const put = async (path: string, text: string) => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await put(`canvas-${id(0)}/canvas.dohc.json`, JSON.stringify(newCanvas("Plan", id(0))));
  const deleted = { ...newCanvas("Old", id(1)), deleted: true };
  await put(`canvas-${id(1)}/canvas.dohc.json`, JSON.stringify(deleted));
  await put(`canvas-${id(2)}/canvas.dohc.json`, "{");
  await put("Tasks/automations.yaml", "automations: [");
  await expect(preview()).resolves.toMatchObject({
    canvases: 1,
    canvasesLeft: { count: 1, names: [`canvas-${id(2)}/canvas.dohc.json`] },
    automations: 0,
    automationsLeft: { count: 1, names: ["Tasks/automations.yaml"] },
  });
});

describe("copying", () => {
  it("copies into the confirmed folder and lists the new workspace", async () => {
    const { destination } = (await preview()) as { destination: string };
    await expect(copy(destination)).resolves.toMatchObject({
      workspaceId: "copied",
      files: 1,
      canvases: 0,
      leftOut: { secrets: { count: 1 } },
    });
    expect(await readFile(join(destination, "notes/a.md"), "utf8")).toBe("# A\n");
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "copied" }));
    expect(release).toHaveBeenCalledOnce();
  });

  it("makes nothing in a folder dohc never offered or the person declined", async () => {
    await expect(copy(`${scratch}/work/other`)).rejects.toThrow("chosen through dohc");
    const { destination } = (await preview()) as { destination: string };
    confirmed = false;
    await expect(copy(destination)).rejects.toThrow(cloudSyncFolderCancelledError().message);
    expect(createFolder).not.toHaveBeenCalled();
  });

  it("lists nothing when the copy can't open, and lets go of the notes", async () => {
    const { destination } = (await preview()) as { destination: string };
    sessions = null;
    await expect(copy(destination)).rejects.toThrow(/Restart dohc/);
    expect(register).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
});
