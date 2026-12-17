import { mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerWorkspaceHeadingsIpcHandlers, createWorkspaceFilesIpc } from "./workspaceFilesIpc";
import { workspaceFileOperations } from "./workspaceFileOperations";
import { registerOperations } from "./operationTable";
import { createExplorerMenuIpc } from "./explorerMenuIpc";
import { explorerMenuOperations } from "./explorerMenuOperations";
import { CHANNELS } from "./channels";
import { ExplorerMenuEntries } from "./bridgeContract";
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
import { deferred } from "../testing/deferred";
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
  let memberRole: "admin" | "member" | undefined;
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
      memberRoleOf: () => memberRole,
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
    setMemberRole: (role: "admin" | "member" | undefined) => {
      memberRole = role;
    },
  };
}

describe("registered workspace file handlers", () => {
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

  it("registers all file, heading, and menu channels with their trust and parser order", async () => {
    const h = await harness();
    expect([...h.handlers.keys()]).toEqual([
      workspaceFileOperations.listWorkspaceFiles.channel,
      workspaceFileOperations.createWorkspaceFile.channel,
      workspaceFileOperations.createWorkspaceFolder.channel,
      workspaceFileOperations.moveWorkspacePath.channel,
      workspaceFileOperations.deleteWorkspacePath.channel,
      workspaceFileOperations.undoHistoryOperation.channel,
      workspaceFileOperations.exportWorkspaceZip.channel,
      workspaceFileOperations.exportDocumentFile.channel,
      workspaceFileOperations.importWorkspaceFiles.channel,
      workspaceFileOperations.readWorkspaceText.channel,
      workspaceFileOperations.readDocumentPreview.channel,
      workspaceFileOperations.writeWorkspaceText.channel,
      workspaceFileOperations.writeWorkspaceAsset.channel,
      workspaceFileOperations.pickImageFiles.channel,
      workspaceFileOperations.openFileExternally.channel,
      workspaceFileOperations.readExternalOpen.channel,
      CHANNELS.listWorkspaceHeadings,
      explorerMenuOperations.readExplorerMenu.channel,
      explorerMenuOperations.revealExplorerPath.channel,
    ]);
    for (const channel of h.handlers.keys()) {
      const payload =
        channel === workspaceFileOperations.readWorkspaceText.channel
          ? { workspaceId: "workspace", relativePath: "notes.md" }
          : null;
      await expect(h.invoke(channel, payload, false)).rejects.toThrow("untrusted");
    }
    await expect(
      h.invoke(workspaceFileOperations.readWorkspaceText.channel, null, false),
    ).rejects.toThrow("untrusted");
    expect(h.listing).not.toHaveBeenCalled();
    expect(h.openDialog).not.toHaveBeenCalled();
    expect(h.change).not.toHaveBeenCalled();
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

  describe.each(["exportWorkspaceZip", "exportDocumentFile", "pickImageFiles"] as const)(
    "%s dialog",
    (name) => {
      it.each(["retireRenderer", "retirePhysical", "reenterWorkspace"] as const)(
        "rejects %s while open before returning picks or writing",
        async (invalidate) => {
          const h = await harness();
          const target = join(await createTestScratch("file-dialog-target-"), "out");
          const started = deferred();
          const held = deferred();
          h.saveDialog.mockImplementation(async () => {
            started.resolve();
            await held.promise;
            return { canceled: false, filePath: target };
          });
          h.openDialog.mockImplementation(async () => {
            started.resolve();
            await held.promise;
            return { canceled: false, filePaths: [target] };
          });
          const result = h.invoke(
            workspaceFileOperations[name].channel,
            name === "exportDocumentFile"
              ? {
                  workspaceId: "workspace",
                  kind: "markdown",
                  content: "body",
                  suggestedName: "document",
                }
              : { workspaceId: "workspace" },
          );
          await started.promise;
          h[invalidate]();
          held.resolve();
          await expect(result).rejects.toThrow();
          await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
          expect(h.renderPdf).not.toHaveBeenCalled();
          expect(h.change).not.toHaveBeenCalled();
        },
      );
    },
  );

  it("rechecks the exact workspace after the PDF render before writing the export", async () => {
    const h = await harness();
    const target = join(await createTestScratch("pdf-target-"), "document.pdf");
    h.saveDialog.mockResolvedValue({ canceled: false, filePath: target });
    const started = deferred();
    const held = deferred<Uint8Array>();
    h.renderPdf.mockImplementation(() => {
      started.resolve();
      return held.promise;
    });
    const result = h.invoke(workspaceFileOperations.exportDocumentFile.channel, {
      workspaceId: "workspace",
      kind: "pdf",
      content: "<html>body</html>",
      suggestedName: "document",
    });
    await started.promise;
    h.reenterWorkspace();
    held.resolve(new Uint8Array([37, 80, 68, 70]));
    await expect(result).rejects.toThrow();
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("returns only picked image bytes and refuses external opens after projection retirement", async () => {
    const h = await harness();
    const images = await createTestScratch("image-picks-");
    const image = join(images, "image.png");
    await writeFile(image, new Uint8Array([1, 2, 3]));
    h.openDialog.mockResolvedValue({ canceled: false, filePaths: [image] });
    await expect(h.invoke(workspaceFileOperations.pickImageFiles.channel)).resolves.toEqual({
      files: [{ name: "image.png", mediaType: "image/png", bytes: new Uint8Array([1, 2, 3]) }],
    });
    await writeFile(join(h.workspace.rootPath, "notes.md"), "body");
    h.repair.mockImplementation(async () => {
      h.retirePhysical();
    });
    await expect(
      h.invoke(workspaceFileOperations.openFileExternally.channel, {
        workspaceId: "workspace",
        relativePath: "notes.md",
      }),
    ).rejects.toThrow();
    expect(h.openPath).not.toHaveBeenCalled();
  });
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
  it("offers New folder in a joined workspace only for the role main holds from the relay, and never on Home", async () => {
    const h = await harness();
    h.setSharedScope({ access: "edit", ended: false, membership: true });
    const offersFolder = async (surface: "files" | "home" = "files") =>
      ExplorerMenuEntries.parse(
        await h.invoke(explorerMenuOperations.readExplorerMenu.channel, {
          workspaceId: "workspace",
          kind: "root",
          surface,
          pinned: false,
        }),
      ).some((entry) => entry.kind === "item" && entry.id === "new-folder");
    expect(await offersFolder()).toBe(false);
    h.setMemberRole("member");
    expect(await offersFolder()).toBe(false);
    h.setMemberRole("admin");
    expect(await offersFolder("files")).toBe(true);
    expect(await offersFolder("home")).toBe(false);
    h.setSharedScope(null);
    const objectIds = ExplorerMenuEntries.parse(
      await h.invoke(explorerMenuOperations.readExplorerMenu.channel, {
        workspaceId: "workspace",
        path: "money",
        kind: "folder",
        surface: "home-object",
        pinned: false,
      }),
    ).flatMap((entry) => (entry.kind === "item" ? [entry.id] : []));
    expect(objectIds).toEqual([
      "share",
      "rename",
      "pin",
      "show-history",
      "copy-path",
      "export-zip",
      "open-externally",
      "delete",
    ]);
    // Another account's level is not this one's: no New page or New folder until Switch account succeeds.
    h.setSharedScope({ access: "edit", ended: false, membership: true, writer: "other" });
    const offered = ExplorerMenuEntries.parse(
      await h.invoke(explorerMenuOperations.readExplorerMenu.channel, {
        workspaceId: "workspace",
        kind: "root",
        surface: "files",
        pinned: false,
      }),
    ).flatMap((entry) => (entry.kind === "item" ? [entry.id] : []));
    expect(offered).toEqual(["export-zip"]);
  });

  it("reads the menu inside the sender's own workspace and requires surface", async () => {
    const h = await harness();
    await expect(
      h.invoke(explorerMenuOperations.readExplorerMenu.channel, {
        workspaceId: "workspace",
        path: "notes.md",
        kind: "file",
        pinned: false,
      }),
    ).rejects.toThrow();
    await expect(
      h.invoke(explorerMenuOperations.readExplorerMenu.channel, {
        workspaceId: "foreign",
        path: "notes.md",
        kind: "file",
        surface: "files",
        pinned: false,
      }),
    ).rejects.toThrow("changed workspaces");
    await expect(
      h.invoke(
        explorerMenuOperations.readExplorerMenu.channel,
        {
          workspaceId: "workspace",
          path: "notes.md",
          kind: "file",
          surface: "files",
          pinned: false,
        },
        false,
      ),
    ).rejects.toThrow("untrusted");
  });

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

  it("bypasses WorkspaceFileListingCache when canUseCachedFileListing returns false", async () => {
    const h = await harness();
    h.listing.mockResolvedValueOnce({
      files: [{ path: "first.md", kind: "file" }],
      folders: [],
    });
    const first = (await h.invoke(workspaceFileOperations.listWorkspaceFiles.channel, {
      workspaceId: "workspace",
      allowCached: true,
    })) as { files: Array<{ path: string }> };
    expect(first.files.map((file) => file.path)).toEqual(["first.md"]);
    expect(h.listing).toHaveBeenCalledTimes(1);

    // Warm cache hit while observation is healthy.
    const cached = (await h.invoke(workspaceFileOperations.listWorkspaceFiles.channel, {
      workspaceId: "workspace",
      allowCached: true,
    })) as { files: Array<{ path: string }>; cached?: boolean };
    expect(cached.cached).toBe(true);
    expect(h.listing).toHaveBeenCalledTimes(1);

    // Degraded observation forces a fresh listing even when allowCached is requested,
    // and never publishes that unwatched walk into WorkspaceFileListingCache.
    h.setAllowCachedListings(false);
    h.listings.invalidate({ workspaceId: "workspace" });
    h.listing.mockResolvedValueOnce({
      files: [
        { path: "first.md", kind: "file" },
        { path: "external.md", kind: "file" },
      ],
      folders: [],
    });
    const refreshed = (await h.invoke(workspaceFileOperations.listWorkspaceFiles.channel, {
      workspaceId: "workspace",
      allowCached: true,
    })) as { files: Array<{ path: string }>; cached?: boolean };
    expect(refreshed.cached).toBeUndefined();
    expect(refreshed.files.map((file) => file.path)).toEqual(["first.md", "external.md"]);
    expect(h.listing).toHaveBeenCalledTimes(2);

    // Once observation recovers, the unwatched listing must not survive as a cached hit.
    h.setAllowCachedListings(true);
    h.listing.mockResolvedValueOnce({
      files: [
        { path: "first.md", kind: "file" },
        { path: "external.md", kind: "file" },
        { path: "recovered.md", kind: "file" },
      ],
      folders: [],
    });
    const afterRecovery = (await h.invoke(workspaceFileOperations.listWorkspaceFiles.channel, {
      workspaceId: "workspace",
      allowCached: true,
    })) as { files: Array<{ path: string }>; cached?: boolean };
    expect(afterRecovery.cached).toBeUndefined();
    expect(afterRecovery.files.map((file) => file.path)).toEqual([
      "first.md",
      "external.md",
      "recovered.md",
    ]);
    expect(h.listing).toHaveBeenCalledTimes(3);
  });
});
