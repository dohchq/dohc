import {
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerWorkspaceHeadingsIpcHandlers, createWorkspaceFilesIpc } from "./workspaceFilesIpc";
import { workspaceFileOperations } from "./workspaceFileOperations";
import { registerOperations } from "./operationTable";
import { createExplorerMenuIpc } from "./explorerMenuIpc";
import { explorerMenuOperations } from "./explorerMenuOperations";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import { WorkspaceFileListingCache } from "../workspaces/workspaceFileListingCache";
import { createWorkspaceFileMutationOwner } from "../workspaces/workspaceFileMutationOwner";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import { createExactRendererWorkspaceReferenceOwner } from "../window/exactRendererWorkspaceReference";
import { readWorkspaceText } from "../workspaces/workspaceAssets";
import { createOwnedWorkspaceFileReader } from "../workspaces/ownedWorkspaceFileReader";
import { listFiles } from "../workspaces/workspaceFiles";
import { workspaceWriteRefusal, type ShareViewWriteScope } from "../workspaces/shareWriteGate";
import { createTestScratch } from "../workspaces/testTemp";
import type { OperationHistory } from "../workspaces/workspaceHistoryOperations";
import { systemMarkedCopies, type MarkedCopies } from "../workspaces/markedCopies";
import { isInside } from "../security/pathContainment";

type Sender = { id: number };
type Event = { sender: Sender; trusted: boolean };
type Workspace = RegistryEntry & { attachmentId: symbol };

afterEach(() => vi.unstubAllEnvs());

async function harness(history?: OperationHistory) {
  const rootPath = await createTestScratch("workspace-ipc-");
  const workspace: Workspace = {
    workspaceId: "workspace",
    rootPath,
    attachmentId: Symbol("attachment"),
    kind: "personal",
    mode: "local-first",
  };
  let generation = 1;
  let physicalCurrent = true;
  let rendererCurrent = true;
  const state = {};
  const withOperation = createRendererWorkspaceOperationRunner({
    currentSession: (_sender: Sender) => {
      const captured = generation;
      return {
        workspaceId: workspace.workspaceId,
        attachmentId: workspace.attachmentId,
        generation: captured,
        isCurrent: () => rendererCurrent && generation === captured,
      };
    },
    withPhysicalOperation: async <Result>(
      id: string,
      work: (operation: {
        workspace: Workspace;
        state: typeof state;
        signal: AbortSignal;
        assertCurrent(): void;
      }) => Result | Promise<Result>,
    ) => {
      if (id !== workspace.workspaceId && id !== "foreign") throw new Error("unknown workspace");
      const selectedWorkspace =
        id === "foreign"
          ? { ...workspace, workspaceId: id, attachmentId: Symbol("foreign") }
          : workspace;
      return work({
        workspace: selectedWorkspace,
        state,
        signal: new AbortController().signal,
        assertCurrent: () => {
          if (!physicalCurrent) throw new Error("physical retired");
        },
      });
    },
  });
  type Operation = Parameters<Parameters<typeof withOperation>[3]>[0];
  const references = createExactRendererWorkspaceReferenceOwner<Sender, Workspace, Operation>(
    withOperation,
  );
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const registerHandler = (
    channel: string,
    handler: (event: Event, payload: unknown) => unknown,
  ) => {
    expect(handlers.has(channel)).toBe(false);
    handlers.set(channel, handler);
  };
  const trusted = (event: Event) => {
    if (!event.trusted) throw new Error("untrusted");
  };
  const change = vi.fn<ShareViewFiles["change"]>(async () => {
    throw new Error("share mutation refused");
  });
  const shareFiles: Pick<ShareViewFiles, "change" | "list" | "read"> = {
    change,
    list: async () => {
      throw new Error("unexpected shared listing");
    },
    read: async () => {
      throw new Error("unexpected shared read");
    },
  };
  const mutations = createWorkspaceFileMutationOwner<Event, Workspace>({
    historyFor: () =>
      history ?? {
        resolveFiles: async () => {
          throw new Error("Unexpected file resolution");
        },
        readHistoryOperation: async () => {
          throw new Error("Unexpected History kind read");
        },
        readHistoryPage: async () => {
          throw new Error("Unexpected History read");
        },
        undoHistoryOperation: async () => {
          throw new Error("Unexpected Undo");
        },
      },
    assertTrustedSender: trusted,
    withRendererWorkspaceOperation: (event, id, work) =>
      withOperation(event.sender, id, "mutation retired", async (operation) =>
        work({
          assertCurrent: () => operation.assertCurrent(),
          authorityId: operation.workspace.attachmentId,
          workspace: operation.workspace,
          capture: null,
          signal: operation.signal,
          yDocSessions: {
            withDocumentUnowned: async (_authority, _path, run) => run(),
            markDeletedUnderPath: () => undefined,
          },
        }),
      ),
    shareViewFiles: shareFiles,
    trashItem: async () => {
      throw new Error("trash unavailable");
    },
    localPerson: async () => ({ kind: "human", humanId: "local:test" }),
    notifyRenderer: () => undefined,
    shareViewEdited: () => undefined,
    logError: () => undefined,
  });
  const openDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }));
  const saveDialog = vi.fn<() => Promise<{ canceled: boolean; filePath?: string }>>(async () => ({
    canceled: true,
  }));
  const listing = vi.fn(async () => listFiles(workspace.rootPath));
  const lookup = vi.fn(async (_workspace: Workspace, paths: readonly string[]) =>
    listFiles(workspace.rootPath, { paths }),
  );
  const readText = vi.fn(async (_workspace: Workspace, path: string) =>
    readWorkspaceText(workspace.rootPath, path),
  );
  const assertWritable = vi.fn((entry: Workspace) => {
    const refusal = workspaceWriteRefusal(entry.shareView);
    if (refusal) throw new Error(refusal);
  });
  const repair = vi.fn<() => Promise<void>>(async () => undefined);
  const openPath = vi.fn(async (_path: string) => "");
  const system = systemMarkedCopies(await createTestScratch("marked-copies-profile-"));
  const registered: Pick<RegistryEntry, "workspaceId" | "rootPath" | "shareView">[] = [workspace];
  const markedCopies = {
    folder: system.folder,
    copy: vi.fn<MarkedCopies["copy"]>(system.copy),
    // The mark itself is the system's; here it only has to land on the copy.
    mark: vi.fn<MarkedCopies["mark"]>(async (path) => {
      await stat(path);
    }),
  };
  const reveal = vi.fn();
  const renderPdf = vi.fn<() => Promise<Uint8Array>>(async () => new Uint8Array([37, 80, 68, 70]));
  const notify = vi.fn();
  const largeFiles = {
    allow: vi.fn(async (_workspace: Workspace, _sender: Sender) => true),
    copied: vi.fn((_workspace: Workspace, _paths: readonly string[]) => {}),
  };
  const listings = new WorkspaceFileListingCache();
  let allowCachedListings = true;
  const fileOwner = createWorkspaceFilesIpc<Sender, Event, Workspace, Operation>({
    app: { isPackaged: false },
    dialog: { showOpenDialog: openDialog, showSaveDialog: saveDialog },
    shell: { openPath },
    markedCopies,
    withRendererWorkspaceOperation: withOperation,
    exactRendererWorkspaceReferences: references,
    workspaceFileListings: listings,
    canUseCachedFileListing: () => allowCachedListings,
    workspaceFileMutations: mutations,
    listOwnedWorkspaceFilesFor: listing,
    readOwnedWorkspaceTextFor: readText,
    readOwnedWorkspaceAssetFor: (workspace, path) =>
      createOwnedWorkspaceFileReader({ workspace, files: shareFiles }).readAsset(path),
    lookupOwnedWorkspaceFilesFor: lookup,
    assertWritableWorkspace: assertWritable,
    shareViewFiles: shareFiles,
    listWorkspaces: () => registered,
    ensureOwnedProjectionCurrent: repair,
    renderHtmlToPdf: renderPdf,
    notifyRenderer: notify,
    largeFiles,
  });
  registerOperations<typeof workspaceFileOperations, Event, Operation>(
    {
      handle: registerHandler,
      assertTrustedSender: trusted,
      withActiveWorkspace: (event: Event, id, message, work) =>
        withOperation(event.sender, id, message, work),
    },
    workspaceFileOperations,
    fileOwner,
  );

  registerWorkspaceHeadingsIpcHandlers<Sender, Event, Workspace, Operation>({
    registerHandler,
    assertTrustedSender: trusted,
    withRendererWorkspaceOperation: withOperation,
    readOwnedWorkspaceTextFor: readText,
  });

  let sharedScope: ShareViewWriteScope | null = null;
  registerOperations<typeof explorerMenuOperations, Event, Operation>(
    {
      handle: registerHandler,
      assertTrustedSender: trusted,
      withActiveWorkspace: (event: Event, id, message, work) =>
        withOperation(event.sender, id, message, work),
    },
    explorerMenuOperations,
    createExplorerMenuIpc<Event, Workspace, Operation>({
      sharedViewOf: () => sharedScope,
      ensureOwnedProjectionCurrent: repair,
      shell: { showItemInFolder: reveal },
      platform: "linux",
    }),
  );
  const invoke = async (
    channel: string,
    payload: unknown = { workspaceId: "workspace" },
    isTrusted = true,
  ) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`missing ${channel}`);
    return handler({ sender: { id: 1 }, trusted: isTrusted }, payload);
  };
  return {
    workspace,
    shareFiles,
    registered,
    lookup,
    listings,
    handlers,
    invoke,
    change,
    openDialog,
    saveDialog,
    listing,
    readText,
    repair,
    openPath,
    markedCopies,
    reveal,
    renderPdf,
    notify,
    largeFiles,
    retireRenderer: () => {
      rendererCurrent = false;
    },
    retirePhysical: () => {
      physicalCurrent = false;
    },
    reenterWorkspace: () => {
      generation += 1;
    },
    setSharedScope: (scope: ShareViewWriteScope | null) => {
      sharedScope = scope;
    },
    setAllowCachedListings: (allowed: boolean) => {
      allowCachedListings = allowed;
    },
  };
}

describe("registered workspace file handlers", () => {
  it("asks about files too large to sync before a canvas import copies anything", async () => {
    const h = await harness();
    const stage = await createTestScratch("large-drop-");
    await mkdir(join(stage, "Shoot"));
    await writeFile(join(stage, "Shoot", "notes.md"), "notes");
    await writeFile(join(stage, "Shoot", "film.mp4"), "");
    await truncate(join(stage, "Shoot", "film.mp4"), 11 * 1024 * 1024);
    const drop = (fields: object) =>
      h.invoke(workspaceFileOperations.importWorkspaceFiles.channel, {
        workspaceId: h.workspace.workspaceId,
        droppedPaths: [join(stage, "Shoot")],
        ...fields,
      });
    h.largeFiles.allow.mockImplementationOnce(async () => {
      expect(await readdir(h.workspace.rootPath)).not.toContain("Shoot");
      return false;
    });
    await expect(drop({ canvas: true })).resolves.toMatchObject({
      imported: ["Shoot/notes.md"],
      skippedSources: [
        { path: "Shoot/film.mp4", reason: "large-declined", bytes: 11 * 1024 * 1024 },
      ],
    });
    expect(h.largeFiles.copied).not.toHaveBeenCalled();
    await expect(drop({ canvas: true })).resolves.toMatchObject({ skipped: 0 });
    expect(h.largeFiles.allow).toHaveBeenCalledTimes(2);
    const [[, copied]] = h.largeFiles.copied.mock.calls as [[Workspace, string[]]];
    expect(copied.toSorted()).toEqual(["Shoot (2)/film.mp4", "Shoot (2)/notes.md"]);
    // Only a canvas places what it imports.
    await expect(drop({})).resolves.toMatchObject({ skipped: 0 });
    expect(h.largeFiles.allow).toHaveBeenCalledTimes(2);
  });

  it("reads the current owner's PDF and never falls back to a stale shared copy", async () => {
    const h = await harness();
    await writeFile(join(h.workspace.rootPath, "Floor.pdf"), "%PDF-local");
    const read = () =>
      h.invoke(workspaceFileOperations.readDocumentPreview.channel, {
        workspaceId: h.workspace.workspaceId,
        relativePath: "Floor.pdf",
        requestId: crypto.randomUUID(),
      });
    const pdf = (content: string) => ({ kind: "pdf", bytes: new TextEncoder().encode(content) });
    await expect(read()).resolves.toEqual(pdf("%PDF-local"));
    h.workspace.shareView = {} as Workspace["shareView"];
    h.shareFiles.read = async () => ({
      kind: "asset",
      bytes: Buffer.from("%PDF-owner"),
      mediaType: "application/pdf",
    });
    await expect(read()).resolves.toEqual(pdf("%PDF-owner"));
    h.shareFiles.read = async () => {
      throw new Error("Share revoked");
    };
    await expect(read()).rejects.toThrow("Share revoked");
  });

  it.each([
    ["listWorkspaceFiles", {}, "File listing stopped because this window changed workspaces."],
    [
      "readWorkspaceText",
      { relativePath: "notes.md" },
      "File read stopped because this window changed workspaces.",
    ],
    [
      "readDocumentPreview",
      { requestId: crypto.randomUUID(), relativePath: "layout.pdf" },
      "Preview stopped because this window changed workspaces.",
    ],
    [
      "openFileExternally",
      { relativePath: "notes.md" },
      "External file open stopped because this window changed workspaces.",
    ],
    [
      "readExternalOpen",
      { relativePath: "notes.md" },
      "External file open stopped because this window changed workspaces.",
    ],
  ] as const)("refuses a foreign workspace selector for %s", async (name, fields, message) => {
    const h = await harness();
    await expect(
      h.invoke(workspaceFileOperations[name].channel, { ...fields, workspaceId: "foreign" }),
    ).rejects.toThrow(message);
    expect(h.listing).not.toHaveBeenCalled();
    expect(h.readText).not.toHaveBeenCalled();
    expect(h.repair).not.toHaveBeenCalled();
    expect(h.openPath).not.toHaveBeenCalled();
  });
});

it("names one folder's files without listing the home", async () => {
  const h = await harness();
  await mkdir(join(h.workspace.rootPath, "tasks", "Done.md"), { recursive: true });
  await writeFile(join(h.workspace.rootPath, "tasks", "Untitled.md"), "");
  await expect(
    h.invoke(workspaceFileOperations.listWorkspaceFiles.channel, {
      workspaceId: "workspace",
      folderPath: "tasks",
    }),
  ).resolves.toMatchObject({
    files: [{ path: "tasks/Untitled.md", kind: "file" }],
    folders: ["tasks", "tasks/Done.md"],
  });
  expect(h.listing).not.toHaveBeenCalled();
});

describe("opening a file externally", () => {
  const bytes = new Uint8Array([7, 1, 2, 3, 0, 255]);
  const open = (h: Awaited<ReturnType<typeof harness>>, relativePath: string) =>
    h.invoke(workspaceFileOperations.openFileExternally.channel, {
      workspaceId: "workspace",
      relativePath,
    });

  async function expectMarkedCopy(h: Awaited<ReturnType<typeof harness>>, original: string) {
    expect(h.openPath).toHaveBeenCalledOnce();
    const opened = h.openPath.mock.calls[0]![0];
    expect(opened).not.toBe(await realpath(original));
    expect(isInside(h.markedCopies.folder, opened)).toBe(true);
    expect(basename(opened)).toBe(basename(original));
    expect(new Uint8Array(await readFile(opened))).toEqual(bytes);
    expect(h.markedCopies.mark).toHaveBeenCalledExactlyOnceWith(opened);
    expect((await stat(opened)).mode & 0o222).toBe(0);
    expect(new Uint8Array(await readFile(original))).toEqual(bytes);
  }

  it("opens a file in a share mount as a marked copy", async () => {
    const h = await harness();
    const original = join(h.workspace.rootPath, "shared-with-me", "alex", "report.bin");
    await mkdir(dirname(original), { recursive: true });
    await writeFile(original, bytes);
    await open(h, "shared-with-me/alex/report.bin");
    await expectMarkedCopy(h, original);
  });
});

describe("registered native menu handlers", () => {
  it("contains explorer reveals before passing a path to the OS", async () => {
    const h = await harness();
    await expect(
      h.invoke(explorerMenuOperations.revealExplorerPath.channel, {
        workspaceId: "workspace",
        path: "../outside.md",
      }),
    ).rejects.toThrow();
    expect(h.reveal).not.toHaveBeenCalled();
    await writeFile(join(h.workspace.rootPath, "notes.md"), "body");
    await expect(
      h.invoke(explorerMenuOperations.revealExplorerPath.channel, {
        workspaceId: "workspace",
        path: "notes.md",
      }),
    ).resolves.toBeUndefined();
    expect(h.reveal).toHaveBeenCalledWith(expect.stringMatching(/notes\.md$/));
  });

  it("refuses a reveal outside the workspace, through a link that leaves it, or with no path", async () => {
    const h = await harness();
    const outside = await createTestScratch("reveal-outside-");
    await writeFile(join(outside, "secret.md"), "secret");
    await symlink(
      outside,
      join(h.workspace.rootPath, "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const reveal = (path?: string) =>
      h.invoke(explorerMenuOperations.revealExplorerPath.channel, {
        workspaceId: "workspace",
        ...(path !== undefined ? { path } : {}),
      });
    for (const path of [
      "../outside.md",
      join(outside, "secret.md"),
      "escape/secret.md",
      "escape",
    ]) {
      await expect(reveal(path), path).rejects.toThrow();
    }
    await expect(reveal()).rejects.toThrow();
    expect(h.reveal).not.toHaveBeenCalled();

    await writeFile(join(h.workspace.rootPath, "notes.md"), "body");
    await expect(reveal("notes.md")).resolves.toBeUndefined();
    expect(h.reveal).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/notes\.md$/));
  });
});
