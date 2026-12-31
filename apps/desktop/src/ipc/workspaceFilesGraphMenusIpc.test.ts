import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { WRITE_ASSET_MAX_BYTES } from "./bridgeConstants";
import { isStagedDragCopy } from "../canvasFileDrag";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { marker, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { MAX_PICKED_IMAGES } from "./bridgeContract";
import { describe, expect, it, vi } from "vitest";
import { registerWorkspaceHeadingsIpcHandlers, createWorkspaceFilesIpc } from "./workspaceFilesIpc";
import { workspaceFileOperations } from "./workspaceFileOperations";
import { registerOperations } from "./operationTable";
import { createExplorerMenuIpc } from "./explorerMenuIpc";
import { explorerMenuOperations } from "./explorerMenuOperations";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import { WorkspaceFileListingCache } from "../workspaces/workspaceFileListingCache";
import * as policy from "../workspaces/workspaceListingVisibility";
import { createRendererWorkspaceOperationRunner } from "../window/rendererWorkspaceOperation";
import { createExactRendererWorkspaceReferenceOwner } from "../window/exactRendererWorkspaceReference";
import { readWorkspaceText } from "../workspaces/workspaceAssets";
import { createOwnedWorkspaceFileReader } from "../workspaces/ownedWorkspaceFileReader";
import { listFiles } from "../workspaces/workspaceFiles";
import { workspaceWriteRefusal } from "../workspaces/shareWriteGate";
import { createTestScratch } from "../workspaces/testTemp";
import { testRoomHome } from "../workspaces/testRoomHome";
import {
  removeMarkedCopies,
  systemMarkedCopies,
  type MarkedCopies,
} from "../workspaces/markedCopies";
import { isInside } from "../security/pathContainment";
import { buildStoreZip } from "../workspaces/zipWriter";

type Sender = { id: number };
type Event = { sender: Sender; trusted: boolean };
type Workspace = RegistryEntry & { attachmentId: symbol };

async function harness(versionId = "main") {
  const rootPath = await createTestScratch("workspace-ipc-");
  const workspace: Workspace = {
    workspaceId: "workspace",
    rootPath,
    attachmentId: Symbol("attachment"),
    kind: "personal",
    mode: "local-first",
  };
  const state = {};
  const withOperation = createRendererWorkspaceOperationRunner({
    currentSession: (_sender: Sender) => {
      return {
        workspaceId: workspace.workspaceId,
        attachmentId: workspace.attachmentId,
        generation: 1,
        isCurrent: () => true,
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
        assertCurrent: () => undefined,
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
  function unexpectedMutation(): never {
    throw new Error("Unexpected workspace file mutation");
  }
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
  const readLocalAssetHead = vi.fn(async (path: string) => ({
    path,
    objectId: "object-" + path,
    sha256: sha256Hex(await readFile(join(workspace.rootPath, path))),
  }));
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
  const startDrag = vi.fn((_file: string) => true);
  const pressed = vi.fn(() => true);
  const canvas = newCanvas("Plans");
  canvas.roomId = "channel_wire_home";
  const drag = {
    workspaceId: workspace.workspaceId,
    channelId: "plans",
    cardId: crypto.randomUUID(),
    reference: "R".repeat(43),
    path: "Site plan.png",
  };
  canvas.cards.push({
    id: drag.cardId,
    reference: drag.reference,
    bounds: { x: 0, y: 0, width: 460, height: 325 },
    z: 1,
  });
  async function placeFile(
    bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  ) {
    const path = join(rootPath, marker(canvas.id));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, print(canvas));
    await writeFile(join(rootPath, drag.path), bytes);
    return bytes;
  }
  const renderPdf = vi.fn<() => Promise<Uint8Array>>(async () => new Uint8Array([37, 80, 68, 70]));
  const notify = vi.fn();
  const largeFiles = {
    allow: vi.fn(async (_workspace: Workspace, _sender: Sender) => true),
    copied: vi.fn((_workspace: Workspace, _paths: readonly string[]) => {}),
  };
  const listings = new WorkspaceFileListingCache();
  const healthy = vi.fn(() => true);
  const fileOwner = createWorkspaceFilesIpc<Sender, Event, Workspace, Operation>({
    app: { isPackaged: false },
    dialog: { showOpenDialog: openDialog, showSaveDialog: saveDialog },
    shell: { openPath },
    markedCopies,
    withRendererWorkspaceOperation: withOperation,
    exactRendererWorkspaceReferences: references,
    workspaceFileListings: listings,
    canUseCachedFileListing: healthy,
    workspaceFileMutations: {
      createFile: unexpectedMutation,
      createFolder: unexpectedMutation,
      duplicateFile: unexpectedMutation,
      movePath: unexpectedMutation,
      deletePath: unexpectedMutation,
      undoHistoryOperation: unexpectedMutation,
      readHistoryOperation: unexpectedMutation,
      writeText: unexpectedMutation,
      writeAsset: unexpectedMutation,
      saveOfficeCopy: unexpectedMutation,
    },
    listOwnedWorkspaceFilesFor: listing,
    readOwnedWorkspaceTextFor: readText,
    readOwnedWorkspaceAssetFor: (workspace, ...args) =>
      createOwnedWorkspaceFileReader({
        workspace,
        files: shareFiles,
        readLocalAssetHead,
      }).readAsset(...args),
    lookupOwnedWorkspaceFilesFor: lookup,
    assertWritableWorkspace: assertWritable,
    shareViewFiles: shareFiles,
    listWorkspaces: () => registered,
    ensureOwnedProjectionCurrent: repair,
    withVersionLock: (_, work) => work(versionId),
    roomHome: () => testRoomHome(workspace),
    exportRoom: async (_, channelId) => {
      if (channelId === "plans")
        return { wireId: "channel_wire_home", folder: "canvas-" + canvas.id };
      return channelId === "room" ? { wireId: "channel_wire_home", folder: "canvas-1" } : null;
    },
    resolveReference: async (_, reference) => ({
      status: "found",
      state: "live",
      reference,
      target: { kind: "file", objectId: "object-" + drag.path, versionId: "main" },
      path: drag.path,
      createdAtMs: 0,
      registration: "registered",
    }),
    beginFileDrag: () => ({ pressed, start: startDrag }),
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

  registerOperations<typeof explorerMenuOperations, Event, Operation>(
    {
      handle: registerHandler,
      assertTrustedSender: trusted,
      withActiveWorkspace: (event: Event, id, message, work) =>
        withOperation(event.sender, id, message, work),
    },
    explorerMenuOperations,
    createExplorerMenuIpc<Event, Workspace, Operation>({
      sharedViewOf: () => null,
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
    invoke,
    openDialog,
    saveDialog,
    listing,
    listings,
    healthy,
    refresh: async (previousRevision?: string) => {
      const { channel, result } = workspaceFileOperations.refreshCanvasFiles;
      return result.parse(
        await invoke(channel, { workspaceId: workspace.workspaceId, previousRevision }),
      );
    },
    readText,
    readLocalAssetHead,
    repair,
    openPath,
    markedCopies,
    reveal,
    drag,
    placeFile,
    startDrag,
    pressed,
    registered,
    largeFiles,
  };
}

describe("registered workspace file handlers", () => {
  it("drags a separate named snapshot and keeps the original even if the recipient moves it", async () => {
    const h = await harness();
    const bytes = await h.placeFile();
    const { channel } = workspaceFileOperations.dragCanvasFile;
    await h.invoke(channel, { ...h.drag, expectedObjectId: "object-" + h.drag.path });
    const [copy] = h.startDrag.mock.calls[0]!;
    expect(basename(copy)).toBe(h.drag.path);
    expect(isInside(h.markedCopies.folder, copy)).toBe(true);
    expect((await stat(copy)).mode & 0o222).toBe(0);
    await expect(writeFile(copy, "edited in place")).rejects.toMatchObject({
      code: expect.stringMatching(/^(EPERM|EACCES)$/),
    });
    expect(await readFile(copy)).toEqual(bytes);
    await rename(copy, join(await createTestScratch("drop-"), h.drag.path));
    expect(await readFile(join(h.workspace.rootPath, h.drag.path))).toEqual(bytes);
    await h.invoke(channel, h.drag);
    const [second] = h.startDrag.mock.calls[1]!;
    expect(second).not.toBe(copy);
    h.startDrag.mockReturnValueOnce(false);
    await h.invoke(channel, h.drag);
    const [cancelled] = h.startDrag.mock.calls[2]!;
    await expect(stat(cancelled)).rejects.toMatchObject({ code: "ENOENT" });
    h.startDrag.mockImplementationOnce(() => {
      throw new Error("Missing drag icon");
    });
    await expect(h.invoke(channel, h.drag)).rejects.toThrow("icon");
    const [failed] = h.startDrag.mock.calls[3]!;
    await expect(stat(failed)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(second)).toEqual(bytes);
    await removeMarkedCopies(h.markedCopies);
    await expect(stat(second)).rejects.toMatchObject({ code: "ENOENT" });
    expect(h.openPath).not.toHaveBeenCalled();
    expect(h.saveDialog).not.toHaveBeenCalled();
  });

  it("refuses a staged PDF in another window but accepts the saved copy", async () => {
    const from = await harness();
    const to = await harness();
    from.drag.path = "Floor plan (2).PDF";
    const bytes = Buffer.alloc(2 * 1024 * 1024, " ");
    bytes.write("%PDF-1.7\n");
    bytes.write("%%EOF\n", bytes.length - 6);
    await from.placeFile(bytes);
    await from.invoke(workspaceFileOperations.dragCanvasFile.channel, from.drag);
    const [copy] = from.startDrag.mock.calls[0]!;
    expect(basename(copy)).toBe(from.drag.path);
    expect(isStagedDragCopy(copy)).toBe(true);
    const drop = (path: string) =>
      to.invoke(workspaceFileOperations.importWorkspaceFiles.channel, {
        workspaceId: to.workspace.workspaceId,
        droppedPaths: [path],
        canvas: true,
      });
    await expect(drop(copy)).resolves.toMatchObject({
      imported: [],
      skippedSources: [{ path: from.drag.path, reason: "workspace-data" }],
    });
    const saved = join(await createTestScratch("saved-"), from.drag.path);
    await rename(copy, saved);
    await expect(drop(saved)).resolves.toMatchObject({ imported: [from.drag.path], skipped: 0 });
    expect(sha256Hex(await readFile(join(to.workspace.rootPath, from.drag.path)))).toBe(
      sha256Hex(bytes),
    );
  });

  it("skips staging on release and rechecks file origin if a received workspace appeared during the read", async () => {
    const h = await harness();
    const { channel } = workspaceFileOperations.dragCanvasFile;
    const nested = join(h.workspace.rootPath, "Studio");
    await mkdir(nested);
    h.drag.path = "Studio/" + h.drag.path;
    const bytes = await h.placeFile();
    const head = { path: h.drag.path, objectId: "object-" + h.drag.path, sha256: sha256Hex(bytes) };
    h.readLocalAssetHead.mockImplementationOnce(async () => {
      h.pressed.mockReturnValue(false);
      return head;
    });
    await h.invoke(channel, h.drag);
    await expect(stat(h.markedCopies.folder)).rejects.toMatchObject({ code: "ENOENT" });
    h.pressed.mockReturnValue(true);
    h.readLocalAssetHead.mockImplementationOnce(async () => {
      h.registered.push({
        workspaceId: "received",
        rootPath: nested,
        shareView: {} as Workspace["shareView"],
      });
      return head;
    });
    await expect(h.invoke(channel, h.drag)).rejects.toThrow("private");
    expect(h.startDrag).not.toHaveBeenCalled();
    expect(await readdir(h.markedCopies.folder)).toEqual([]);
  });

  it("requires the saved private placement and its current local Main object before dragging", async () => {
    const h = await harness();
    const { channel } = workspaceFileOperations.dragCanvasFile;
    const { drag } = h;
    await h.placeFile();
    await expect(h.invoke(channel, drag, false)).rejects.toThrow("untrusted");
    for (const changed of [
      { workspaceId: "foreign" },
      { channelId: "other" },
      { cardId: crypto.randomUUID() },
      { reference: "Q".repeat(43) },
      { expectedObjectId: "different-picture" },
      { path: "different.png" },
      { path: "shared-with-me/Team/a.jpg" },
      { path: "App/index.html" },
      { path: "../other.png" },
      { destination: "file.png" },
    ])
      await expect(h.invoke(channel, { ...drag, ...changed })).rejects.toThrow();
    h.readLocalAssetHead.mockResolvedValueOnce({
      path: drag.path,
      objectId: "replacement",
      sha256: sha256Hex(await readFile(join(h.workspace.rootPath, drag.path))),
    });
    await expect(h.invoke(channel, drag)).rejects.toThrow("same file");
    await writeFile(join(h.workspace.rootPath, drag.path), "<html>renamed file</html>");
    await expect(h.invoke(channel, drag)).rejects.toThrow("extension");
    h.workspace.sharedChannels = [
      {
        shareId: "s",
        channelWireId: "channel_wire_home",
        access: "read-write",
        granterEmail: null,
        relayUrl: "https://relay.test",
        recipientUserId: "owner",
      },
    ];
    await expect(h.invoke(channel, drag)).rejects.toThrow("private");
    delete h.workspace.sharedChannels;
    h.workspace.shareView = {} as Workspace["shareView"];
    await expect(h.invoke(channel, drag)).rejects.toThrow("private");
    const other = await harness("draft");
    await other.placeFile();
    await expect(other.invoke(channel, other.drag)).rejects.toThrow("Main");
    expect(h.startDrag).not.toHaveBeenCalled();
    expect(other.startDrag).not.toHaveBeenCalled();
  });

  it("reads export policy on every drag and checks it again after reading the picture", async () => {
    const h = await harness();
    const { rootPath } = h.workspace;
    const { channel } = workspaceFileOperations.dragCanvasFile;
    const bytes = await h.placeFile();
    await mkdir(join(rootPath, ".dohc"), { recursive: true });
    const files = join(rootPath, ".dohc/files.toml");
    await writeFile(files, '[[rule]]\npath = "Site plan.png"\ntracked = false');
    await expect(h.invoke(channel, h.drag)).rejects.toThrow("file rules");
    await unlink(files);
    const rules = join(rootPath, ".dohc/visibility.toml");
    const deny = (rule: string) => writeFile(rules, '[[rule]]\npath = "Site plan.png"\n' + rule);
    for (const rule of [
      'visibility = "hidden"',
      'export = "excluded"',
      'export = "redacted"',
      "?",
    ]) {
      await deny(rule);
      await expect(h.invoke(channel, h.drag)).rejects.toThrow();
    }
    expect(h.readLocalAssetHead).not.toHaveBeenCalled();
    await unlink(rules);
    h.readLocalAssetHead.mockImplementationOnce(async (path) => {
      await deny('export = "excluded"');
      return { path, objectId: "object-" + path, sha256: sha256Hex(bytes) };
    });
    await expect(h.invoke(channel, h.drag)).rejects.toThrow("export");
    expect(h.startDrag).not.toHaveBeenCalled();
    expect(await readdir(h.markedCopies.folder)).toEqual([]);
  });

  it.each(["redacted", "shared", "version", "changed folder", "ready", "regular"])(
    "checks the playable copy again after picking a location (%s)",
    async (change) => {
      const h = await harness(change === "version" ? "spare" : "main");
      const { rootPath, workspaceId } = h.workspace;
      const destination = join(await createTestScratch("playable-"), "Review.html");
      await writeFile(destination, "Existing file");
      for (const path of ["A.md", "B.png"]) await writeFile(join(rootPath, path), "body");
      h.saveDialog.mockImplementationOnce(async () => {
        if (change === "redacted" || change === "regular") {
          await mkdir(join(rootPath, ".dohc"), { recursive: true });
          await writeFile(
            join(rootPath, ".dohc/visibility.toml"),
            '[[rule]]\npath = "B.png"\nexport = "redacted"',
          );
        } else if (change === "shared") {
          h.workspace.sharedChannels = [
            {
              shareId: "s",
              channelWireId: "channel_wire_home",
              access: "read-write",
              granterEmail: null,
              relayUrl: "https://relay.test",
              recipientUserId: "owner",
            },
          ];
        }
        return { canceled: false, filePath: destination };
      });
      const playable = {
        paths: ["A.md", "B.png"],
        channelId: "room",
        folder: change === "changed folder" ? "canvas-2" : "canvas-1",
      };
      const save = h.invoke(workspaceFileOperations.exportDocumentFile.channel, {
        workspaceId,
        kind: "html",
        suggestedName: "Review",
        content: "Reviewed",
        ...(change !== "regular" && { playable }),
      });
      const success = change === "ready" || change === "regular";
      if (success) await expect(save).resolves.toEqual({ path: destination });
      else await expect(save).rejects.toThrow(/private|export|Main/);
      expect(h.saveDialog).toHaveBeenCalledOnce();
      expect(await readFile(destination, "utf8")).toBe(success ? "Reviewed" : "Existing file");
    },
  );
  it("opens an owned workbook at the current version and refuses received or macro-bearing files", async () => {
    const h = await harness();
    const parts = [
      { path: "[Content_Types].xml", data: Buffer.from("<Types/>") },
      { path: "xl/workbook.xml", data: Buffer.from("<workbook/>") },
    ];
    const bytes = buildStoreZip(parts);
    const input = { workspaceId: h.workspace.workspaceId, relativePath: "Costs.xlsx" };
    const path = join(h.workspace.rootPath, input.relativePath);
    await writeFile(path, bytes);
    const read = (trusted = true) =>
      h.invoke(workspaceFileOperations.readOfficeFile.channel, input, trusted);
    await expect(read(false)).rejects.toThrow("untrusted");
    await expect(read()).resolves.toEqual({ bytes: new Uint8Array(bytes), versionId: "main" });
    await writeFile(
      path,
      buildStoreZip([...parts, { path: "xl/vbaProject.bin", data: Buffer.of(1) }]),
    );
    await expect(read()).rejects.toThrow("Office file");
    await writeFile(path, bytes);
    h.workspace.shareView = {} as Workspace["shareView"];
    await expect(read()).rejects.toThrow();
  });

  it("refuses to open an Office draft if History excludes the source or the copy", async () => {
    const h = await harness();
    const bytes = buildStoreZip([
      { path: "[Content_Types].xml", data: Buffer.from("<Types/>") },
      { path: "xl/workbook.xml", data: Buffer.from("<workbook/>") },
    ]);
    const input = { workspaceId: h.workspace.workspaceId, relativePath: "Costs.xlsx" };
    await writeFile(join(h.workspace.rootPath, input.relativePath), bytes);
    const folder = join(h.workspace.rootPath, ".dohc");
    await mkdir(folder, { recursive: true });
    for (const path of ["Costs.xlsx", "Costs (edited).xlsx"]) {
      await writeFile(join(folder, "files.toml"), `[[rule]]\npath = "${path}"\ntracked = false\n`);
      await expect(h.invoke(workspaceFileOperations.readOfficeFile.channel, input)).rejects.toThrow(
        "History",
      );
    }
  });

  it("checks History for the first free name even when reopening an edited workbook", async () => {
    const h = await harness();
    const bytes = buildStoreZip([
      { path: "[Content_Types].xml", data: Buffer.from("<Types/>") },
      { path: "xl/workbook.xml", data: Buffer.from("<workbook/>") },
    ]);
    const root = h.workspace.rootPath;
    const read = (relativePath: string) =>
      h.invoke(workspaceFileOperations.readOfficeFile.channel, {
        workspaceId: h.workspace.workspaceId,
        relativePath,
      });
    await writeFile(join(root, "Costs.xlsx"), bytes);
    await writeFile(join(root, "Costs (edited).XLSX"), bytes);
    await expect(read("Costs (edited).XLSX")).resolves.toMatchObject({ versionId: "main" });
    await expect(read("Costs.xlsx")).resolves.toMatchObject({ versionId: "main" });
    await rename(join(root, "Costs (edited).XLSX"), join(root, "Costs (edited).xlsx"));
    await mkdir(join(root, ".dohc"), { recursive: true });
    await writeFile(
      join(root, ".dohc/files.toml"),
      '[[rule]]\npath = "Costs (edited 2).xlsx"\ntracked = false\n',
    );
    await expect(read("Costs (edited).xlsx")).rejects.toThrow("History");
    await expect(read("Costs.xlsx")).rejects.toThrow("History");
    await truncate(join(root, "Costs.xlsx"), 70 * 1024 * 1024);
    await unlink(join(root, ".dohc/files.toml"));
    await expect(read("Costs.xlsx")).rejects.toThrow("73,400,320 bytes");
  });

  it("rechecks both tracked objects before a comparison can use their file tokens", async () => {
    const h = await harness();
    const paths = ["sun.png", "moon.png"];
    for (const path of paths) await writeFile(join(h.workspace.rootPath, path), path);
    const check = (imageObjectIds?: string[]) =>
      h.invoke(workspaceFileOperations.fileTokens.channel, {
        workspaceId: h.workspace.workspaceId,
        paths,
        imageObjectIds,
      });
    const ordinary = await check();
    expect(h.readLocalAssetHead).not.toHaveBeenCalled();
    const ids = paths.map((path) => "object-" + path);
    await expect(check(ids)).resolves.toEqual(ordinary);
    expect(h.readLocalAssetHead.mock.calls).toEqual([["sun.png"], ["moon.png"]]);
    await expect(check([ids[0]!, "different"])).rejects.toThrow();
    h.readLocalAssetHead.mockResolvedValueOnce({
      path: paths[0]!,
      objectId: ids[0]!,
      sha256: sha256Hex(Buffer.from("earlier")),
    });
    await expect(check(ids)).rejects.toThrow();
  });

  it("reports count and size limits while keeping the readable image picks", async () => {
    const h = await harness();
    const root = await createTestScratch("image-picks-");
    const small = join(root, "small.png");
    const large = join(root, "large.png");
    await writeFile(small, "ok");
    await writeFile(large, "");
    await truncate(large, WRITE_ASSET_MAX_BYTES + 1);
    h.openDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: [large, ...Array<string>(MAX_PICKED_IMAGES).fill(small)],
    });
    const result = await h.invoke(workspaceFileOperations.pickImageFiles.channel);
    expect(result).toMatchObject({
      files: Array.from({ length: MAX_PICKED_IMAGES - 1 }, () => ({ name: "small.png" })),
      warning: expect.stringContaining("You chose " + (MAX_PICKED_IMAGES + 1) + " images"),
    });
    expect(result).toMatchObject({
      warning: expect.stringContaining("large.png is " + (WRITE_ASSET_MAX_BYTES + 1) + " bytes"),
    });
  });

  it("asks about files over 10 MB before a canvas import copies anything", async () => {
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

  it("checks the selected picture identity and only gives image bytes on explicit request", async () => {
    const h = await harness();
    const { workspaceId, rootPath } = h.workspace;
    const { channel } = workspaceFileOperations.readDocumentPreview;
    const relativePath = "Artwork.SVG";
    const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    await writeFile(join(rootPath, relativePath), bytes);
    const request = { workspaceId, relativePath, requestId: crypto.randomUUID() };
    const input = { ...request, picture: { expectedObjectId: "object-" + relativePath } };
    await expect(h.invoke(channel, request)).rejects.toThrow("no document preview");
    await expect(h.invoke(channel, input, false)).rejects.toThrow("untrusted");
    await expect(h.invoke(channel, input)).resolves.toEqual({
      kind: "picture",
      mediaType: "image/svg+xml",
      bytes,
    });
    await expect(
      h.invoke(channel, { ...request, picture: { expectedObjectId: "replaced" } }),
    ).rejects.toThrow("same file");
    await expect(h.invoke(channel, { ...input, relativePath: "Floor.pdf" })).rejects.toThrow(
      "supported picture",
    );
  });

  it("keeps hidden, redirected, received and off-Main files out of exported pictures", async () => {
    const h = await harness();
    const { workspaceId, rootPath } = h.workspace;
    const read = (relativePath: string, source = h) =>
      source.invoke(workspaceFileOperations.readDocumentPreview.channel, {
        workspaceId,
        relativePath,
        requestId: crypto.randomUUID(),
        picture: {},
      });
    const folder = join(rootPath, "Album");
    await mkdir(folder);
    await writeFile(join(folder, "cover.png"), "picture");
    await expect(read("Album/cover.png")).resolves.toMatchObject({ kind: "picture" });
    await mkdir(join(rootPath, ".dohc"), { recursive: true });
    const rules = join(rootPath, ".dohc/visibility.toml");
    await writeFile(rules, '[[rule]]\npath = "Album/**"\nexport = "redacted"');
    await expect(read("Album/cover.png")).rejects.toThrow("visible picture");
    await writeFile(rules, '[[rule]]\npath = "Album/**"\nvisibility = "hidden"');
    await symlink(
      folder,
      join(rootPath, "Alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(read("Album/cover.png")).rejects.toThrow("visible picture");
    await expect(read("Alias/cover.png")).rejects.toThrow("original picture");
    await expect(read(".env.png")).rejects.toThrow("visible picture");
    await expect(read("shared-with-me/Team/a.jpg")).rejects.toThrow("visible picture");
    await expect(read("a.jpg", await harness("draft"))).rejects.toThrow("Open Main");
    h.workspace.shareView = {} as Workspace["shareView"];
    await expect(read("a.jpg")).rejects.toThrow("private local home");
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
    ["refreshCanvasFiles", {}, "File listing stopped because this window changed workspaces."],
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
      "fileTokens",
      { paths: ["notes.md"] },
      "File check stopped because this window changed workspaces.",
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

describe("canvas file refresh", () => {
  it("admits only trusted workspace refreshes and keeps the ordinary listing unchanged", async () => {
    const h = await harness();
    const { channel, result } = workspaceFileOperations.refreshCanvasFiles;
    const input = { workspaceId: h.workspace.workspaceId };
    await expect(h.invoke(channel, input, false)).rejects.toThrow("untrusted");
    for (const extra of [
      { filePath: "a.md" },
      { includeListDelivery: true },
      { allowCached: true },
      { previousRevision: "x".repeat(129) },
    ])
      await expect(h.invoke(channel, { ...input, ...extra })).rejects.toThrow();
    expect(h.listing).not.toHaveBeenCalled();
    const first = await h.refresh();
    expect(first).toMatchObject({ kind: "full", revision: expect.any(String) });
    if (first.kind !== "full") throw new Error("Expected a full listing");
    expect(first.listing).not.toHaveProperty("cached");
    const listing = { ...first.listing, cached: true };
    await expect(
      h.invoke(workspaceFileOperations.listWorkspaceFiles.channel, { ...input, allowCached: true }),
    ).resolves.toEqual(listing);
    await expect(h.refresh("unknown")).resolves.toEqual({ ...first, listing });
    const hit = await h.refresh(first.revision);
    expect(hit.kind).toBe("unchanged");
    expect(result.safeParse({ ...hit, listing }).success).toBe(false);
    expect(result.safeParse({ ...hit, cached: false }).success).toBe(false);
  });

  it("keeps names for content saves but reads visibility again, including malformed policy", async () => {
    const h = await harness();
    const { rootPath, workspaceId, attachmentId } = h.workspace;
    await mkdir(join(rootPath, ".dohc"));
    await writeFile(join(rootPath, "a.md"), "before");
    const { revision } = await h.refresh();
    await writeFile(join(rootPath, "a.md"), "after");
    h.listings.observe(workspaceId, attachmentId, [{ kind: "changed", path: "a.md" }]);
    const path = join(rootPath, ".dohc/visibility.toml");
    await writeFile(path, '[[rule]]\npath = "a.md"\nvisibility = "hidden"');
    await expect(h.refresh(revision)).resolves.toMatchObject({
      kind: "unchanged",
      revision,
      cached: true,
      visibility: { status: "ready", rules: [{ path: "a.md", visibility: "hidden" }] },
    });
    await writeFile(path, "[[rule");
    await expect(h.refresh(revision)).resolves.toMatchObject({
      kind: "unchanged",
      revision,
      visibility: { status: "degraded", rules: [] },
    });
    expect(h.listing).toHaveBeenCalledOnce();
  });

  it("refreshes missing paths, moves, deletions, empty folders and new attachments in full", async () => {
    const h = await harness();
    const { rootPath, workspaceId, attachmentId } = h.workspace;
    let { revision } = await h.refresh();
    async function expectWalk(paths: string[], folders: string[] = []) {
      const reply = await h.refresh(revision);
      expect(reply).toMatchObject({
        kind: "full",
        listing: { files: paths.map((path) => ({ path, kind: "file" })), folders },
      });
      expect(reply.revision).toBeDefined();
      expect(reply.revision).not.toBe(revision);
      revision = reply.revision;
    }
    await writeFile(join(rootPath, "a.md"), "new");
    h.listings.observe(workspaceId, attachmentId, [{ kind: "changed", path: "a.md" }]);
    await expectWalk(["a.md"]);
    await rename(join(rootPath, "a.md"), join(rootPath, "b.md"));
    h.listings.invalidate({ workspaceId, paths: ["a.md", "b.md"] });
    await expectWalk(["b.md"]);
    await unlink(join(rootPath, "b.md"));
    h.listings.invalidate({ workspaceId });
    await expectWalk([]);
    await mkdir(join(rootPath, "Empty"));
    h.listings.invalidate({ workspaceId });
    await expectWalk([], ["Empty"]);
    h.workspace.attachmentId = Symbol("reattached");
    await expectWalk([], ["Empty"]);
    h.healthy.mockReturnValue(false);
    await expect(h.refresh(revision)).resolves.toEqual({
      kind: "full",
      listing: { files: [], folders: ["Empty"], visibility: expect.any(Object) },
    });
  });

  it("answers both callers of an invalidated in-flight walk without another walk or revision", async () => {
    const h = await harness();
    const { workspaceId, rootPath } = h.workspace;
    await writeFile(join(rootPath, "a.md"), "before");
    h.listing.mockImplementationOnce(async () => {
      const listing = await listFiles(rootPath);
      h.listings.invalidate({ workspaceId });
      return listing;
    });

    const replies = await Promise.all([h.refresh(), h.refresh()]);
    expect(h.listing).toHaveBeenCalledOnce();
    for (const reply of replies) {
      expect(reply).toEqual({
        kind: "full",
        listing: {
          files: [{ path: "a.md", kind: "file" }],
          folders: [],
          visibility: expect.objectContaining({ status: "ready" }),
        },
      });
    }
    const next = await h.refresh();
    expect(h.listing).toHaveBeenCalledTimes(2);
    expect(next.revision).toBeDefined();
    await expect(h.refresh(next.revision)).resolves.toMatchObject({
      kind: "unchanged",
      cached: true,
    });
  });

  it.each(["replacement", "unhealthy", "retired"])(
    "checks for %s during the visibility read",
    async (change) => {
      const h = await harness();
      const { revision } = await h.refresh();
      const read = policy.readWorkspaceListingVisibility;
      const spy = vi
        .spyOn(policy, "readWorkspaceListingVisibility")
        .mockImplementationOnce(async (workspace) => {
          await mkdir(join(workspace.rootPath, "New"));
          if (change === "replacement")
            await h.invoke(workspaceFileOperations.listWorkspaceFiles.channel);
          if (change === "unhealthy") h.healthy.mockReturnValue(false);
          if (change === "retired") h.workspace.attachmentId = Symbol("retired");
          return read(workspace);
        });
      try {
        if (change === "retired")
          await expect(h.refresh(revision)).rejects.toThrow("changed workspaces");
        else
          await expect(h.refresh(revision)).resolves.toEqual({
            kind: "full",
            listing: { files: [], folders: ["New"], visibility: expect.any(Object) },
          });
      } finally {
        spy.mockRestore();
      }
    },
  );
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
