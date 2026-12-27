import {
  getShareCopyDetails,
  listLiveDocuments,
  requestDeclaredWriteTool,
  retryKeptEdits,
  saveRecoveryCopy,
  stopLiveEditing,
} from "@dohc/mcp/tools";
import { SHARE_OMITTED_CONNECTIONS } from "@dohc/workspace-contracts/links";
import { type OwnerLiveQuarantine } from "../ipc/bridgeContract";
import { pendingStopHarness } from "../testing/ownerLiveStop.test-helper";
import { stopNamedOwnerLiveDocument } from "../ipc/relaySharesIpc";
import { createShareCopyReader } from "../ipc/shareCopyHandler";
import { workspaceRemoteMatchesCredentials } from "../workspaces/chatRelayIdentity";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import {
  closeTestStorages,
  testStorage,
  testHandler,
  request as relayRequest,
  SHARE_WEB_ORIGIN,
  RELAY_EXCHANGE_KEY,
} from "@dohc/sync-relay/testing";
import { historyPageFields } from "../testing/historyPageFixture";
import { parseCliResult, type CliFileWrite } from "@dohc/cli/protocol";
import { createTestScratch } from "../workspaces/testTemp";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directDocumentProjection } from "../workspaces/documentProjection";
import { VersionFilesError, type VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { executeCli } from "@dohc/cli";
import {
  CLI_PROTOCOL_VERSION,
  cliTransportResponseSchema,
  type CliRequestWithoutToken,
} from "@dohc/cli/protocol";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import { createDesktopCliServer } from "./desktopCliServer";
import {
  createWorkspaceVersionActions,
  type WorkspaceVersionActionDependencies,
} from "../ipc/workspaceVersionActions";
import { handleCliRequestLine } from "./cliServer";
import type { CliServerOptions, CliServerHandle } from "./cliServer";
import { versionFilesWords } from "./versionFilesWords";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import type { JoinedSharedChannel, RegistryEntry } from "../workspaces/registryStore";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import type { DesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import type { AuthoredPathChanges } from "../workspaces/workspaceEngineCapture";
import { readWorkspaceEnginePolicy } from "../workspaces/workspaceEnginePolicyFile";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import { realpathSync } from "node:fs";
import { readDeleteRecovery, waitForRecovery } from "../workspaces/workspaceDeleteRecovery";
import { openedLocalState } from "../testing/preparedLocalState";
import type { ShareViewWriteScope } from "../workspaces/shareWriteGate";

type State = Record<string, never>;
type Dependencies = Parameters<typeof createDesktopCliServer<State>>[0];
// What the CLI reads from the engine, plus what shared version changes call.
type Capture = NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>> &
  Pick<
    WorkspaceEngineCapture,
    | "switchVersion"
    | "finishVersionSwitch"
    | "mergeVersionIntoMain"
    | "updateVersionFromMain"
    | "setVersionArchived"
    | "resolveConflict"
    | "writeApprovedFiles"
  >;

// A share view of some files, at View.
const SHARED_VIEW: ShareViewWriteScope = { access: "view", ended: false, membership: false };

function requestThrough(options: () => CliServerOptions) {
  const token = "a".repeat(64);
  return async (input: CliRequestWithoutToken) => {
    const line = await handleCliRequestLine(JSON.stringify({ ...input, token }), token, options());
    const response = cliTransportResponseSchema.parse(JSON.parse(line));
    if (!response.ok) throw Error(response.error);
    return response.result;
  };
}

function fixture(
  rootPath = resolve("cli-workspace"),
  canonicalizeRoot: (root: string) => string = resolve,
) {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath,
    kind: "personal",
    mode: "local-first",
    remote: { serverUrl: "https://cloud.test", ownerUserId: "owner" },
  };
  const rows = new Map([[workspace.workspaceId, workspace]]);
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id) => rows.get(id) ?? null,
    canonicalizeRoot,
    createState: (): State => ({}),
  });
  const store = {
    findThreadChannelId: vi.fn(async () => "channel"),
    getChannelWireId: vi.fn(async () => "wire"),
  } as unknown as DesktopLinkedChatStore;
  const dispatchStore = {} as ReturnType<Dependencies["agentDispatchStoreHandleFor"]>["store"];
  const capture = {
    fileObjectIdForPath: vi.fn(async () => "object"),
    keepOutsideChange: vi.fn(async (_path: string) => true),
    filePathForObjectId: vi.fn(async () => "notes.md"),
    listMoments: vi.fn<Capture["listMoments"]>(),
    readMoment: vi.fn<Capture["readMoment"]>(),
    listKeptCopies: vi.fn<Capture["listKeptCopies"]>(),
    saveKeptCopy: vi.fn<Capture["saveKeptCopy"]>(),
    restoreProtectedCopy: vi.fn<Capture["restoreProtectedCopy"]>(),
    discardProtectedCopy: vi.fn<Capture["discardProtectedCopy"]>(),
    heldNoteChange: vi.fn<Capture["heldNoteChange"]>(),
    listRetainedCopies: vi.fn<Capture["listRetainedCopies"]>(),
    deleteRetainedCopies: vi.fn<Capture["deleteRetainedCopies"]>(),
    listVersions: vi.fn<Capture["listVersions"]>(async () => ({
      versions: [],
      activeVersionId: "main",
    })),
    ...historyPageFields,
    compareVersions: vi.fn<Capture["compareVersions"]>(async () => ({
      files: [],
      nextAfterPath: null,
    })),
    listOpenConflictsPage: vi.fn<Capture["listOpenConflictsPage"]>(async () => ({
      conflicts: [],
      nextAfterConflictId: null,
    })),
    switchVersion: vi.fn<Capture["switchVersion"]>(async (versionId) => ({
      activeVersionId: versionId,
      changedFileCount: 2,
    })),
    finishVersionSwitch: vi.fn<Capture["finishVersionSwitch"]>(async () => null),
    mergeVersionIntoMain: vi.fn<Capture["mergeVersionIntoMain"]>(async () => ({
      mergedFileCount: 3,
      unchangedFileCount: 1,
      conflictCount: 0,
      replacedProtectedPaths: [".env"],
      skippedProtectedPaths: [],
    })),
    updateVersionFromMain: vi.fn<Capture["updateVersionFromMain"]>(async () => ({
      mergedFileCount: 1,
      unchangedFileCount: 0,
      conflictCount: 0,
      replacedProtectedPaths: [],
      skippedProtectedPaths: [".env"],
    })),
    setVersionArchived: vi.fn<Capture["setVersionArchived"]>(async () => undefined),
    writeApprovedFiles: vi.fn<Capture["writeApprovedFiles"]>(async () => ({})),
    resolveConflict: vi.fn<Capture["resolveConflict"]>(),
    // Writes the file as the capture chain does, refusing one that exists.
    writeAuthoredFile: vi.fn<Capture["writeAuthoredFile"]>(
      async (absolutePath, text, _author, options) => {
        await mkdir(dirname(absolutePath), { recursive: true });
        await options?.beforeWrite?.(
          join(realpathSync(dirname(absolutePath)), basename(absolutePath)),
        );
        try {
          await writeFile(absolutePath, text, { flag: options?.createOnly ? "wx" : "w" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          throw new VersionedTextStoreError("target-path-exists", "File already exists");
        }
        return {
          resolvedAbsolutePath: absolutePath,
          materializeOutcome: "applied",
          objectId: "object",
          momentId: "moment",
          deduped: false,
        };
      },
    ),
    // Runs the move or delete as the capture does, with no live documents to
    // settle: the policy is read once the change runs, History holds every
    // regular file, and the disk has no rename that refuses to replace.
    changePathsAs: vi.fn(
      async (
        _paths: readonly string[],
        _authored: unknown,
        work: (engine: AuthoredPathChanges) => Promise<unknown>,
      ) =>
        await work({
          policy: await readWorkspaceEnginePolicy(rootPath),
          readDuplicate: async () => null,
          hasPath: async () => false,
          duplicateFile: async () => {
            throw new Error("unexpected Duplicate");
          },
          recordDisk: async (_path, files) => [...files],
          moveFile: async () => false,
          rename: async () => undefined,
          delete: async () => "moment",
          undoDelete: async () => undefined,
        }),
    ) as Capture["changePathsAs"],
  };
  let currentCapture: Capture | null = capture;
  let options!: CliServerOptions;
  const daemon = { requestWorkspace: vi.fn() };
  const handle: CliServerHandle = {
    socketPath: "socket",
    tokenPath: "token",
    close: vi.fn(async () => undefined),
  };
  // The shared version changes, run at once as if no window were open.
  const workspaceVersionDependencies: WorkspaceVersionActionDependencies = {
    requireEngineCapture: async () => {
      if (!currentCapture) throw new Error("No capture in this fixture.");
      return { capture: currentCapture };
    },
    versionRound: (_workspaceId, change) => change(),
    notifyRenderer: vi.fn(),
    refreshPendingShare: vi.fn(),
    queueCloudSync: vi.fn(),
    noticesChanged: vi.fn(),
  };
  const dependencies: Dependencies = {
    agentRunUndo: { undo: vi.fn() },
    workspaceVersions: createWorkspaceVersionActions(workspaceVersionDependencies),
    notices: vi.fn(async () => []),
    anyAgentRun: vi.fn(() => false),
    anyRoomOrAutomationRun: vi.fn(() => false),
    anyPrivateQuestion: vi.fn(() => false),
    anyRoomRun: vi.fn(() => false),
    agentSecretHashes: vi.fn(async () => ({ hashes: [] })),
    heldChanges: { change: vi.fn(async () => null) },
    reads: {
      chatFileMentions: vi.fn(async () => null),
      outsideChanges: vi.fn(async () => ({ outsideChanges: [] })),
      drawingRead: vi.fn(async (_workspace, input: { path: string }) => ({
        path: input.path,
        live: false,
        elements: [],
        appState: {},
      })),
      planUndoAgentRun: vi.fn(),
      inboxList: vi.fn(async () => ({ exists: false, items: [], hasMore: false })),
      workspaceSearch: vi.fn(async () => ({
        versionId: "main",
        results: [],
        neighbors: [],
        complete: true,
        indexBuilding: false,
        policyDegraded: false,
        mountsCovered: true,
        sharedChannelRowsUncovered: 0,
        truncated: false,
      })),
      chatLinks: vi.fn(async () => null),
      linksEdges: vi.fn(async () => ({
        versionId: "main",
        files: [],
        entries: [],
        unchecked: [],
        complete: true,
        indexBuilding: false,
        mountsCovered: true,
        nextCursor: null,
      })),
      linksIn: vi.fn(async () => null),
      linksResolve: vi.fn(async () => ({ versionId: "main", results: [], mountsCovered: true })),
      linksConnections: vi.fn(async () => SHARE_OMITTED_CONNECTIONS),
      linksWork: vi.fn(async () => ({ links: [] })),
    },
    automations: () => ({
      automationIdAt: vi.fn(),
      runs: vi.fn(),
      run: vi.fn(),
      serverRuns: vi.fn(),
      serverRun: vi.fn(),
      apply: vi.fn(),
      retry: vi.fn(),
    }),
    buttons: () => ({ inspect: vi.fn(async () => []), press: vi.fn() }),
    findWorkspace: (id) => rows.get(id) ?? null,
    agentYouRun: vi.fn(async (agentId: string) =>
      agentId === "terminal" ? { name: "Terminal" } : null,
    ),
    listWorkspaces: () => [...rows.values()],
    openWorkspaceActivity: vi.fn(async () => undefined),
    activity: {
      engineCaptureFor: vi.fn(() => currentCapture),
      queueCloudSync: vi.fn(),
      agentRunSlot: vi.fn((): AgentRunSlot => null),
      ownRoomMessage: vi.fn(() => () => false),
      roomHome: vi.fn(() => null),
      relistRoom: vi.fn(),
      waitRoom: vi.fn(() => () => {}),
      agentRunWorkspace: vi.fn(() => undefined),
      agentRunBySecret: vi.fn((): AgentRunSlot => null),
      getStatus: vi.fn(() => ({
        state: "synced" as const,
        pendingChangeCount: 0,
        lastSyncedAtMs: null,
        conflictCount: 0,
      })),
      syncSnapshot: vi.fn(() => null),
    },
    linkedChatStoreFor: vi.fn(() => store),
    accountReadOwner: vi.fn(async (): Promise<string | undefined> => undefined),
    currentDaemon: () => daemon,
    agentDispatchStoreHandleFor: vi.fn(() => ({ store: dispatchStore })),
    sharedViewOf: vi.fn(() => null),
    sharedViewHistory: vi.fn(() => {
      throw new Error("No shared view History configured");
    }),
    shareProjection: vi.fn(async () => undefined),
    withPhysicalWorkspaceOperation: (id, work) => authorities.withOperation(id, work),
    collectionEditContextFor: vi.fn(async () => {
      throw new Error("No edit context configured");
    }),
    localPerson: async () => ({ kind: "human", humanId: "local:test" }),
    withEngineAdapter: async () => null,
    liveDocuments: {
      readDocument: vi.fn<Dependencies["liveDocuments"]["readDocument"]>(async ({ path }) => ({
        path,
        state: null,
      })),
      editDocument: vi.fn<Dependencies["liveDocuments"]["editDocument"]>(async ({ path }) => ({
        path,
        changed: false,
      })),
      openSharedDocument: vi.fn<Dependencies["liveDocuments"]["openSharedDocument"]>(async () => {
        throw new Error("No shared session configured");
      }),
      editLiveDocument: vi.fn(async () => {
        throw new Error("No live session configured");
      }),
    },
    trashItem: vi.fn(async () => {
      throw new Error("No system trash in tests");
    }),
    markDeletedUnderPath: vi.fn(),
    documentProjection: directDocumentProjection,
    chatWrites: {} as never,
    startCliServer: vi.fn(async (input) => {
      options = input;
      return handle;
    }),
    stateDir: () => "state",
    localUserDisplayName: () => "Local name",
    localPersonId: () => "person-local",
    notifyRenderer: vi.fn(),
    syncSharedChannelsForChatTarget: vi.fn(async () => undefined),
    chatDispatchService: {
      scanWorkspace: vi.fn(async () => undefined),
      dispatchStateForThread: vi.fn(async () => ({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 0,
        paused: false,
      })),
      retryStoppedRun: vi.fn(async () => false),
      endRunQuietly: vi.fn(() => "not-running" as const),
      selfTestReply: vi.fn(() => null),
      takeCanvasTitle: () => false,
    },
    rememberPendingCliRunMessageLink: vi.fn(),
  };
  return {
    workspace,
    rows,
    authorities,
    capture,
    dependencies,
    create: () => createDesktopCliServer(dependencies),
    options: () => options,
    setCapture: (value: typeof currentCapture) => {
      currentCapture = value;
    },
  };
}

afterEach(() => vi.restoreAllMocks());

it("gives the CLI the rule for which Room messages a Room's run may read", async () => {
  const f = fixture();
  const owner = (message: { authorUserId?: string }) => message.authorUserId === "owner";
  f.dependencies.activity.ownRoomMessage = vi.fn(() => owner);
  await f.create().startDesktopCliServer();
  const keep = f.options().ownRoomMessage?.("workspace");
  const author = { kind: "human", displayName: "Ana" } as const;
  expect(keep?.({ author, authorUserId: "owner" })).toBe(true);
  expect(keep?.({ author, authorUserId: "ana" })).toBe(false);
  expect(f.dependencies.activity.ownRoomMessage).toHaveBeenCalledWith("workspace");
});

it("gives the CLI each home's Rooms as main checks them", async () => {
  const f = fixture();
  const home = { roster: null };
  f.dependencies.activity.roomHome = vi.fn(() => home);
  await f.create().startDesktopCliServer();
  expect(f.options().roomHome?.("workspace")).toBe(home);
  expect(f.dependencies.activity.roomHome).toHaveBeenCalledWith("workspace");
});

it("asks main to check a home's Room when the CLI can't tell whether it is shared, and while an agent waits on it", async () => {
  const f = fixture();
  await f.create().startDesktopCliServer();
  f.options().relistRoom?.("workspace");
  expect(f.dependencies.activity.relistRoom).toHaveBeenCalledExactlyOnceWith("workspace");
  f.options().waitRoom?.("workspace");
  expect(f.dependencies.activity.waitRoom).toHaveBeenCalledExactlyOnceWith("workspace");
});

describe("desktop CLI workspace context", () => {
  it("binds sync stop to the registered workspace and fences a retired attachment", async () => {
    const f = fixture();
    f.dependencies.stopWorkspaceSync = vi.fn(async (operation, author) => {
      operation.assertCurrent();
      expect(operation.workspace.workspaceId).toBe(f.workspace.workspaceId);
      expect(author).toBeUndefined();
      return {
        ok: true as const,
        workspaceId: operation.workspace.workspaceId,
        workspaceSynced: false as const,
      };
    });
    const server = f.create();
    const context = await server.openCliWorkspace(f.workspace);
    await expect(context.stopSync!()).resolves.toMatchObject({
      ok: true,
      workspaceId: "workspace",
    });
    await f.authorities.retireBinding(f.authorities.currentBinding("workspace"), {
      removeBinding() {},
    });
    await expect(context.stopSync!()).rejects.toThrow(
      "This workspace changed while this ran. Try again.",
    );
    await expect(
      context.documents!.create({ path: "plan.md", markdown: "Plan", origin: AGENT_ORIGIN }),
    ).rejects.toThrow("This workspace changed while this ran. Try again.");
    expect(f.dependencies.stopWorkspaceSync).toHaveBeenCalledOnce();
  });
});

// An agent run without an id takes requests only from the accounts the
// registry row records for this computer's person, as an agent you run does.
it("gives an unnamed agent the accounts you post as here", async () => {
  const f = fixture();
  f.rows.set(f.workspace.workspaceId, {
    ...f.workspace,
    sharedChannels: [{ recipientUserId: "me-in-group" } as JoinedSharedChannel],
  });
  const own = await f.create().openCliWorkspace(f.workspace);
  expect(own.requesters).toEqual({
    requesters: ["owner", "me-in-group"],
    unattributedCounts: true,
  });
  const j = joinedFixture();
  const joined = await j.create().openCliWorkspace(j.joined);
  expect(joined.requesters).toEqual({ requesters: ["me"], unattributedCounts: false });
});

it("lets Personal apps run in a joined workspace or a named share, until it ends", async () => {
  const f = fixture();
  expect((await f.create().openCliWorkspace(f.workspace)).personalApps).toBe(false);
  const canvas = { paths: ["canvas-1"], versionId: null, access: "view" };
  const named = { grantedSelector: canvas, fromLink: false };
  for (const [change, allowed] of [
    // A joined member needs no word on links.
    [{}, true],
    [named, true],
    [{ ...named, ended: true }, false],
    [{ ...named, recipientUserId: undefined }, false],
    [{ ...named, fromLink: true }, false],
    // Until the server says whether the copy came from a link, it builds none.
    [{ grantedSelector: canvas }, false],
  ] as const) {
    const j = joinedFixture("view");
    Object.assign(j.joined.shareView!, change);
    expect((await j.create().openCliWorkspace(j.joined)).personalApps).toBe(allowed);
  }
});

describe("a home whose first download hasn't finished", () => {
  const unfinished =
    "This home hasn't finished its first download, so files may be missing. Open it in dohc. If the download stopped, choose this home, then Finish download. Run this again once the home opens.";
  const pendingHome = async () => {
    const f = fixture(await createTestScratch("unfinished-home-"));
    f.rows.set("workspace", { ...f.workspace, joinBootstrapPending: true });
    await f.create().startDesktopCliServer();
    return { ...f, finish: () => f.rows.set("workspace", f.workspace) };
  };

  it("opens for an agent only once the download finishes", async () => {
    const f = await pendingHome();
    await expect(f.options().openWorkspace(f.workspace)).rejects.toThrow(unfinished);
    expect(f.dependencies.openWorkspaceActivity).not.toHaveBeenCalled();
    f.finish();
    await expect(f.options().openWorkspace(f.workspace)).resolves.toBeDefined();
  });

  it("answers a read only once the download finishes", async () => {
    const f = await pendingHome();
    const read = async () => await f.options().reads!.linksWork!(f.workspace, { references: [] });
    await expect(read()).rejects.toThrow(unfinished);
    expect(f.dependencies.reads.linksWork).not.toHaveBeenCalled();
    f.finish();
    await expect(read()).resolves.toEqual({ links: [] });
  });

  it("still gives its sync status", async () => {
    const f = await pendingHome();
    await expect(
      f.options().readWorkspaceStatus!(f.workspace, { mountedShare: false }),
    ).resolves.toMatchObject({ ok: true });
  });
});

describe("raw fileWrite socket requests", () => {
  async function setup() {
    const root = await createTestScratch("dohc-cli-file-write-");
    const f = fixture(root);
    await f.create().startDesktopCliServer();
    const invoke = async (files: CliFileWrite[]) => {
      const line = await handleCliRequestLine(
        JSON.stringify({
          token: "a".repeat(64),
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "fileWrite",
          args: { cwd: root, actor: "agent", requestId: "raw", files },
        }),
        "a".repeat(64),
        f.options(),
      );
      const transport = cliTransportResponseSchema.parse(JSON.parse(line));
      return transport.ok
        ? parseCliResult("fileWrite", transport.result)
        : { ok: false, reason: transport.error };
    };
    return { ...f, invoke };
  }

  it("refuses excluded paths and aliases through raw requests", async () => {
    const f = await setup();
    await mkdir(join(f.workspace.rootPath, ".dohc"), { recursive: true });
    await writeFile(
      join(f.workspace.rootPath, ".dohc/files.toml"),
      '[[rule]]\npath = "hidden.txt"\ntracked = false\n',
    );
    for (const name of ["hidden.txt", ".env", "notes.md", "scene.excalidraw"]) {
      await writeFile(join(f.workspace.rootPath, name), "original");
      const alias = name.replaceAll(".", "_") + ".txt";
      await symlink(join(f.workspace.rootPath, name), join(f.workspace.rootPath, alias));
      expect(await f.invoke([{ path: alias, contentBase64: "bmV3" }])).toMatchObject({ ok: false });
      expect(await readFile(join(f.workspace.rootPath, name), "utf8")).toBe("original");
    }
    expect(await f.invoke([{ path: "hidden.txt", contentBase64: "bmV3" }])).toMatchObject({
      ok: false,
    });
    expect(f.capture.writeAuthoredFile).not.toHaveBeenCalled();
  });

  // History still has the file, and capture has not recorded its deletion yet.
  it("says a create over a file deleted from disk that it is not on disk", async () => {
    const f = await setup();
    const context = await f.create().openCliWorkspace(f.workspace);
    vi.mocked(f.capture.writeAuthoredFile).mockRejectedValue(
      new VersionedTextStoreError("target-path-exists", "File already exists: plan.md"),
    );
    const notOnDisk = (path: string) =>
      `${path} is not on disk, but History still has a version of it, so it was not created. Wait a moment, then create it again. If you are told this again, create it under another path.`;
    expect(
      await f.invoke([{ path: "plan.txt", contentBase64: "bmV3", createOnly: true }]),
    ).toMatchObject({ ok: false, path: "plan.txt", reason: notOnDisk("plan.txt") });
    await expect(
      context.documents!.create({ path: "plan.md", markdown: "Plan", origin: AGENT_ORIGIN }),
    ).rejects.toThrow(notOnDisk("plan.md"));
    // A file at the path keeps the words for one that exists.
    await writeFile(join(f.workspace.rootPath, "plan.txt"), "original");
    await writeFile(join(f.workspace.rootPath, "plan.md"), "original");
    expect(
      await f.invoke([{ path: "plan.txt", contentBase64: "bmV3", createOnly: true }]),
    ).toMatchObject({ ok: false, reason: "File already exists: plan.md" });
    await expect(
      context.documents!.create({ path: "plan.md", markdown: "Plan", origin: AGENT_ORIGIN }),
    ).rejects.toThrow("plan.md already exists. Edit it instead.");
  });
});

describe("raw fileMove and fileDelete socket requests", () => {
  async function setup() {
    const root = await createTestScratch("dohc-cli-file-move-");
    await openedLocalState({ workspaceId: "workspace", rootPath: root });
    const f = fixture(root);
    await f.create().startDesktopCliServer();
    const invoke = async (verb: "fileMove" | "fileDelete", args: Record<string, unknown>) => {
      const line = await handleCliRequestLine(
        JSON.stringify({
          token: "a".repeat(64),
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb,
          args: { cwd: root, actor: "agent", requestId: "raw", ...args },
        }),
        "a".repeat(64),
        f.options(),
      );
      const transport = cliTransportResponseSchema.parse(JSON.parse(line));
      return transport.ok
        ? parseCliResult(verb, transport.result)
        : { ok: false, reason: transport.error };
    };
    return { ...f, root, invoke };
  }

  it("saves recovery and restores a delete retired between the trash move and markDeleted", async () => {
    const f = await setup();
    await mkdir(join(f.root, "folder"));
    await writeFile(join(f.root, "folder/tracked.txt"), "tracked original");
    const rowless = Buffer.from([0xff, 0x00, 0xfe]);
    await writeFile(join(f.root, "folder/rowless.bin"), rowless);
    let drained: Promise<void> | undefined;
    let attachmentId: symbol | undefined;
    vi.mocked(f.capture.changePathsAs).mockImplementation(async (_paths, _authored, work) =>
      work({
        policy: await readWorkspaceEnginePolicy(f.root),
        readDuplicate: async () => null,
        hasPath: async () => false,
        duplicateFile: async () => {
          throw new Error("unexpected Duplicate");
        },
        recordDisk: async () => ["folder/tracked.txt"],
        delete: async () => {
          await expect(lstat(join(f.root, "folder"))).rejects.toMatchObject({ code: "ENOENT" });
          const binding = f.authorities.currentBinding(f.workspace.workspaceId);
          attachmentId = binding.attachmentId;
          drained = f.authorities.retireBinding(binding, { removeBinding() {} });
          return "delete-moment";
        },
        moveFile: async () => false,
        rename: async () => undefined,
        undoDelete: async () => undefined,
      }),
    );
    const history = {
      readHistoryPage: vi.fn(async () => ({
        moments: [{ momentId: "delete-moment", operation: "delete", path: "folder/tracked.txt" }],
        protectedMoments: [],
        nextCursor: null,
      })),
      undoHistoryOperation: vi.fn(async (input: { operationId: string }) => {
        await mkdir(join(f.root, "folder"), { recursive: true });
        await writeFile(join(f.root, "folder/tracked.txt"), "tracked original");
        return {
          operationId: input.operationId,
          versionId: "main",
          momentCount: 1,
          notRestored: [],
          compensationOperationId: "dohc-operation:11111111-1111-4111-8111-111111111111",
          deduped: false,
          materialized: true,
        };
      }),
    };
    f.dependencies.withEngineAdapter = async (_workspace, work) =>
      work(history as unknown as VersionedLiveAdapter);
    try {
      const result = await f.invoke("fileDelete", { path: "folder" });
      expect(result).toMatchObject({
        ok: true,
        operationId: expect.stringMatching(/^dohc-operation:/),
        undo: { available: true },
      });
      if (!result.ok || !("operationId" in result) || typeof result.operationId !== "string")
        throw new Error("Delete returned no operation id");
      const { operationId } = result;
      await drained;
      await waitForRecovery(operationId);
      const record = await readDeleteRecovery(f.root, operationId);
      expect(record).toMatchObject({
        tracked: true,
        paths: ["folder/rowless.bin"],
        staged: expect.any(String),
      });
      expect(
        await readFile(join(f.root, ".dohc/local/trash", record!.staged!, "rowless.bin")),
      ).toEqual(rowless);
      expect(f.dependencies.markDeletedUnderPath).toHaveBeenCalledWith(attachmentId, "folder");
      expect(f.dependencies.trashItem).toHaveBeenCalledOnce();
      const reopened = await f.create().openCliWorkspace(f.workspace);
      expect(
        await reopened.historyUndo!(
          { operationId },
          { attribution: { actorKind: "agent", onBehalfOf: "person-local" } },
        ),
      ).toMatchObject({
        ok: true,
        tracked: { state: "restored", momentCount: 1 },
        restored: ["folder/rowless.bin"],
        remaining: [],
      });
      expect(history.undoHistoryOperation).toHaveBeenCalledOnce();
      expect(await readFile(join(f.root, "folder/tracked.txt"), "utf8")).toBe("tracked original");
      expect(await readFile(join(f.root, "folder/rowless.bin"))).toEqual(rowless);
    } finally {
      await drained;
      await f.authorities.close();
    }
  });

  it("refuses traversal, reserved, secret, and excluded paths, spelled or inside a folder", async () => {
    const f = await setup();
    await writeFile(
      join(f.root, ".dohc/files.toml"),
      '[[rule]]\npath = "hidden/**"\ntracked = false\n',
    );
    await mkdir(join(f.root, "hidden"));
    await writeFile(join(f.root, "hidden/a.txt"), "hidden");
    await mkdir(join(f.root, "app"));
    await writeFile(join(f.root, "app/.env"), "TOKEN=1");
    await writeFile(join(f.root, "plain.txt"), "original");
    for (const path of ["../escape.txt", ".dohc/files.toml", ".env", "hidden", "app"]) {
      expect(await f.invoke("fileDelete", { path })).toMatchObject({ ok: false });
      expect(await f.invoke("fileMove", { fromPath: path, toPath: "elsewhere" })).toMatchObject({
        ok: false,
      });
      expect(
        await f.invoke("fileMove", {
          fromPath: "plain.txt",
          toPath: path === "app" ? "app/.env" : path,
        }),
      ).toMatchObject({ ok: false });
    }
    expect(await readFile(join(f.root, "app/.env"), "utf8")).toBe("TOKEN=1");
    expect(await readFile(join(f.root, "hidden/a.txt"), "utf8")).toBe("hidden");
    expect(await readFile(join(f.root, "plain.txt"), "utf8")).toBe("original");
  });
});

afterEach(closeTestStorages);
async function shareCopyFixture() {
  const root = await createTestScratch("dohc-cli-share-copy-");
  const f = fixture(root);
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: "workspace", ownerUserId: "owner", createdAtMs: 1 });
  const share = {
    shareId: "share",
    workspaceId: "workspace",
    granterUserId: "owner",
    selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
    createdAtMs: 1,
  };
  const grant = {
    grantId: "grant",
    shareId: "share",
    principalKind: "user" as const,
    principalUserId: "friend",
    principalEmail: null,
    access: "edit",
    generation: 1,
    status: "active" as const,
    createdAtMs: 1,
    revokedAtMs: null,
    parentGrantId: null,
  };
  storage.createShare({ share, grant });
  const handler = testHandler(storage, {
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 30000,
      maxPendingRequests: 4,
      maxRequestBytes: 16384,
      maxResponseBytes: 16384,
      timeoutMs: 1000,
    },
  });
  let credentials: CloudCredentials = {
    serverUrl: "https://cloud.test",
    relayUrl: "https://relay.test",
    userId: "owner",
    email: "owner@test",
    token: "secret",
  };
  const generation = 1;
  const remote = vi.fn(async (workspace: RegistryEntry) => {
    if (!workspaceRemoteMatchesCredentials(workspace.remote!, credentials))
      throw Error("Sign in to the account that synced this workspace.");
    return { credentials, credentialGeneration: generation };
  });
  const relay = vi.fn(async (account: CloudCredentials, path: string) => {
    const response = await handler(relayRequest(account.userId, path));
    if (!response.ok)
      throw Error(
        response.status === 404 ? "Share not found." : "Relay failure: " + response.status,
      );
    return response.json();
  });
  f.dependencies.shareCopy = createShareCopyReader({
    remoteForWorkspace: remote,
    currentCredentialGeneration: () => generation,
    relayJson: relay,
  });
  await f.create().startDesktopCliServer();
  const transport = requestThrough(f.options);
  return {
    copy: () =>
      getShareCopyDetails(
        { root, home: "state", request: transport },
        { shareId: "share", grantId: "grant" },
      ),
    relay,
    otherAccount: () => {
      credentials = { ...credentials, userId: "stranger" };
    },
  };
}

describe("share copy through MCP", () => {
  it("returns the owner's exact details without credentials", async () => {
    const f = await shareCopyFixture();
    expect(await f.copy()).toEqual({
      status: "active",
      shareCode: "dohc-share:share:https://relay.test",
      browserInvitationUrl: SHARE_WEB_ORIGIN + "/s/edit/grant",
    });
    expect(f.relay.mock.lastCall?.[1]).toBe("/sync/workspace/shares/share/grants/grant/copy");
  });
  it("refuses another account before contacting the relay", async () => {
    const f = await shareCopyFixture();
    f.otherAccount();
    expect(await f.copy()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Sign in"),
    });
    expect(f.relay).not.toHaveBeenCalled();
  });
});

async function keptEditsFixture(caller = "") {
  const root = await createTestScratch("dohc-cli-kept-edits-");
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, "notes", "plan.md"), "plan");
  await writeFile(join(root, "elsewhere.md"), "elsewhere");
  const cwd = join(root, caller);
  await mkdir(cwd, { recursive: true });
  const f = fixture(root);
  const row = (objectId: string, path: string): OwnerLiveQuarantine => ({
    objectId,
    path,
    reason: "invalid-update",
    storedOn: "this-computer",
    incident: "outbox:delivery:0",
    recovery: "paused",
  });
  const kept: Record<string, OwnerLiveQuarantine[]> = {
    workspace: [row("object-plan", "notes/plan.md")],
    other: [row("object-elsewhere", "elsewhere.md")],
  };
  const save = vi.fn(async (workspace: RegistryEntry, path: string, incident?: string) => {
    const found = kept[workspace.workspaceId]?.find(
      (candidate) =>
        candidate.path === path && (incident === undefined || candidate.incident === incident),
    );
    if (!found)
      throw new Error("dohc has no kept edits for this file now, so there is nothing to save.");
    throw new Error("Unexpected recovery of an existing edit");
  });
  const retry = vi.fn();
  f.dependencies.ownerLiveRecovery = {
    keptEdits: (workspaceId) => kept[workspaceId] ?? [],
    pendingShare: () => [],
    pendingShareWhileOpen: () => [],
    save,
    retry,
    stopAgain: vi.fn(),
  };
  const transport = requestThrough(f.options);
  const ctx = { root: cwd, home: join(root, "state"), request: transport };
  return { ...f, root, ctx, transport, kept, save, retry };
}

describe("kept edits through MCP", () => {
  it("refuses another workspace's kept edits and a path outside this workspace", async () => {
    const f = await keptEditsFixture();
    await f.create().startDesktopCliServer();
    expect(
      await retryKeptEdits(f.ctx, { path: "elsewhere.md", incident: "outbox:delivery:0" }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no kept edits"),
    });
    expect(await saveRecoveryCopy(f.ctx, { path: "elsewhere.md" })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no kept edits"),
    });
    expect(await saveRecoveryCopy(f.ctx, { path: "../outside.md" })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("path rejected"),
    });
    expect(f.retry).not.toHaveBeenCalled();
    expect(f.save.mock.calls.map(([workspace, path]) => [workspace.workspaceId, path])).toEqual([
      ["workspace", "elsewhere.md"],
    ]);
  });
});

// Both agent doors reach Live documents' list, Stop and Resume through the
// desktop CLI server, wired as main wires them: the dialog's own actions,
// with a stand-in server that hosts notes/plan.md.
async function liveDocumentsFixture(options: { caller?: string } = {}) {
  const f = await keptEditsFixture(options.caller);
  const h = pendingStopHarness("workspace", "notes/plan.md", "object-plan", {
    ownerLiveQuarantines: () => f.kept.workspace ?? [],
  });
  h.relay.mockImplementation(async (_credentials, path, init) => {
    expect(path.startsWith("/sync/workspace/live-host")).toBe(true);
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    return { ok: true, objectId: "object-plan", path: body.path, status: "preparing" };
  });
  const activity = vi.fn();
  const authors: unknown[] = [];
  const operationOf = (operation: { workspace: RegistryEntry; assertCurrent(): void }) =>
    operation as unknown as { workspace: { workspaceId: string }; assertCurrent(): void };
  f.dependencies.ownerLiveDocuments = {
    list: (operation, input) => h.actions.list(input, operationOf(operation)),
    stop: (operation, input) => (
      authors.push(input.author),
      stopNamedOwnerLiveDocument(
        h.actions,
        {
          liveDocument: async () => h.document,
          sendRendererActivity: activity,
        },
        { workspaceId: operation.workspace.workspaceId, ...input },
        operationOf(operation),
      )
    ),
    resume: (operation, input) => (
      authors.push(input.author),
      h.actions.resume(
        { workspaceId: operation.workspace.workspaceId, ...input },
        operationOf(operation),
      )
    ),
  };
  await f.create().startDesktopCliServer();
  const { transport, ctx } = f;
  const cli = async (...argv: string[]) => {
    const result = await executeCli({
      argv: ["document", ...argv, "--json"],
      cwd: ctx.root,
      env: {},
      request: transport,
    });
    if (!result.stdout) return { ok: false, reason: result.stderr };
    const { schemaVersion: _schemaVersion, ...answer } = JSON.parse(result.stdout);
    return answer;
  };
  const doors = {
    cli: {
      list: () => cli("live"),
      stop: (path: string, objectId?: string) =>
        objectId === undefined ? cli("stop", path) : cli("stop", path, "--object-id", objectId),
      resume: (path: string) => cli("resume", path),
    },
    mcp: {
      list: () => listLiveDocuments(ctx, {}),
      stop: (path: string, objectId?: string) =>
        stopLiveEditing(ctx, objectId === undefined ? { path } : { path, objectId }),
      resume: (path: string) => requestDeclaredWriteTool(ctx, "dohc_resume_live_editing", { path }),
    },
  };
  return { ...f, h, authors, doors };
}

describe.each(["cli", "mcp"] as const)("live documents through %s", (door) => {
  it("refuses a received share, a received workspace, and a received marker before reaching the server", async () => {
    const shared = await liveDocumentsFixture({ caller: "shared-with-me/received" });
    const received = await liveDocumentsFixture();
    vi.mocked(received.dependencies.sharedViewOf).mockReturnValue(SHARED_VIEW);
    const marked = await liveDocumentsFixture();
    marked.workspace.shareView = {} as RegistryEntry["shareView"];
    for (const f of [shared, received, marked]) {
      const path = f === shared ? "plan.md" : "notes/plan.md";
      for (const answer of [
        await f.doors[door].list(),
        await f.doors[door].stop(path),
        await f.doors[door].resume(path),
      ]) {
        expect(answer).toMatchObject({
          ok: false,
          reason: expect.stringContaining("original workspace"),
        });
      }
      expect(f.h.relay).not.toHaveBeenCalled();
      expect(f.h.ownerLiveStop).not.toHaveBeenCalled();
      expect(f.authors).toEqual([]);
    }
  });

  it("refuses a Resume path outside the workspace or under shared-with-me", async () => {
    const f = await liveDocumentsFixture();
    await mkdir(join(f.root, "shared-with-me", "received"), { recursive: true });
    for (const [path, reason] of [
      ["../x.md", "path rejected (traversal): ../x.md"],
      ["shared-with-me/received/plan.md", "path rejected (reserved)"],
    ]) {
      expect(await f.doors[door].resume(path)).toEqual({
        ok: false,
        reason: expect.stringContaining(reason),
      });
    }
    expect(f.h.relay).not.toHaveBeenCalled();
    expect(f.authors).toEqual([]);
  });
});

it("credits a Resume from a run proven by its secret to the run's agent", async () => {
  const f = await liveDocumentsFixture();
  const runSecret = "b".repeat(64);
  vi.mocked(f.dependencies.activity.agentRunSlot).mockReturnValue({
    run: { agentId: "codex", onBehalfOf: "person", agentRunId: "run-1", depth: 0, dispatch: "run" },
    secret: runSecret,
  });
  expect(
    await f.transport({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "liveResume",
      args: { cwd: f.root, actor: "agent", path: "notes/plan.md" },
      runSecret,
    } as CliRequestWithoutToken),
  ).toEqual({ ok: true, path: "notes/plan.md" });
  expect(f.authors).toEqual([
    { kind: "agent", agentId: "codex", onBehalfOf: expect.any(String), depth: 0 },
  ]);
});

it("refuses a held change read in a shared view instead of answering that nothing is held", async () => {
  const f = fixture(await createTestScratch("held-change-shared-"));
  const read = vi.fn(async () => null);
  f.dependencies.heldChanges.change = read;
  vi.mocked(f.dependencies.sharedViewOf).mockReturnValue(SHARED_VIEW);
  await f.create().startDesktopCliServer();
  const send = requestThrough(f.options);

  const cli = await executeCli({
    argv: ["document", "held", "a.md"],
    cwd: f.workspace.rootPath,
    env: {},
    request: send,
  });
  expect(cli.exitCode).not.toBe(0);
  expect(cli.stderr).toContain("original workspace");
  const { readHeldChange } = await import("@dohc/mcp/tools");
  expect(
    await readHeldChange(
      { root: f.workspace.rootPath, home: "state", request: send },
      { path: "a.md" },
    ),
  ).toMatchObject({ ok: false, reason: expect.stringContaining("original workspace") });
  expect(read).not.toHaveBeenCalled();
});

// A joined workspace: a share view of a whole workspace, at the member level.
function joinedFixture(access: "view" | "comment" | "edit" = "comment") {
  const f = fixture();
  const shareView = {
    shareId: "share-1",
    granterUserId: "owner",
    recipientUserId: "me",
    relayUrl: "https://relay.test",
    granterEmail: null,
    genericChatWritable: false,
    grantedSelector: { paths: [], versionId: null, access, wholeWorkspace: true as const },
  } as unknown as NonNullable<RegistryEntry["shareView"]>;
  const joined: RegistryEntry = { ...f.workspace, remote: undefined, shareView };
  f.rows.set(joined.workspaceId, joined);
  f.dependencies.sharedViewOf = vi.fn(() => ({ access, ended: false, membership: true }));
  f.setCapture(null);
  return { ...f, joined };
}

const AGENT_ORIGIN = {
  attribution: { actorKind: "agent" as const, onBehalfOf: "person-local", depth: 0 },
};

describe("a received copy that takes no writes, through the CLI", () => {
  const AGENT_AUTHOR = {
    kind: "agent" as const,
    agentId: "claude-code",
    onBehalfOf: "person-local",
    depth: 0,
  };

  // Workspace membership ended, so a joined copy takes no write, whatever
  // level its marker still names.
  it("refuses every page and record write", async () => {
    const f = joinedFixture("edit");
    const context = await f.create().openCliWorkspace(f.joined);
    await expect(
      context.collections!.writes.createRecord({
        collectionPath: "tasks",
        name: "b",
        author: AGENT_AUTHOR,
      }),
    ).rejects.toThrow("Adding a Collection record isn't possible here. Your membership ended.");
    await expect(
      context.collections!.writes.setFields({
        recordPath: "tasks/a.md",
        fields: { title: "A" },
        author: AGENT_AUTHOR,
      }),
    ).rejects.toThrow("Changing a Collection record isn't possible here. Your membership ended.");
    await expect(
      context.documents!.create({ path: "top.md", markdown: "Top", origin: AGENT_ORIGIN }),
    ).rejects.toThrow("Adding a page isn't possible here. Your membership ended.");
    await expect(
      context.documents!.edit({
        path: "notes/plan.md",
        edit: { replacement: "More" },
        origin: AGENT_ORIGIN,
      }),
    ).rejects.toThrow("Editing a page isn't possible here. Your membership ended.");
  });

  it("refuses every page and record write in a received share while another account is signed in", async () => {
    const f = joinedFixture("edit");
    f.dependencies.sharedViewOf = vi.fn(() => ({
      access: "edit" as const,
      ended: false,
      membership: false,
      writer: "other" as const,
    }));
    const context = await f.create().openCliWorkspace(f.joined);
    const why =
      "isn't possible here. This computer is signed in to a different account than the one the owner invited.";
    await expect(
      context.collections!.writes.createRecord({
        collectionPath: "tasks",
        name: "b",
        author: AGENT_AUTHOR,
      }),
    ).rejects.toThrow(`Adding a Collection record ${why}`);
    await expect(
      context.collections!.writes.setFields({
        recordPath: "tasks/a.md",
        fields: { title: "A" },
        author: AGENT_AUTHOR,
      }),
    ).rejects.toThrow(`Changing a Collection record ${why}`);
    await expect(
      context.documents!.create({ path: "top.md", markdown: "Top", origin: AGENT_ORIGIN }),
    ).rejects.toThrow(`Adding a page ${why}`);
    await expect(
      context.documents!.edit({
        path: "notes/plan.md",
        edit: { replacement: "More" },
        origin: AGENT_ORIGIN,
      }),
    ).rejects.toThrow(`Editing a page ${why}`);
  });
});

it("runs workspace search for CLI and MCP in the original workspace and refuses received shares and mounts", async () => {
  const f = fixture(await createTestScratch("workspace-search-cli-"));
  const answer = {
    versionId: "main",
    results: [
      {
        id: "page:obj-1",
        kind: "page" as const,
        title: "Tokyo Trip",
        path: "Projects/tokyo.md",
        objectId: "obj-1",
        snippet: "Booked Shinjuku hotel.",
        matchedTerms: ["tokyo", "hotel"],
        related: [
          {
            kind: "record" as const,
            edge: "wikilink" as const,
            direction: "out" as const,
            title: "Shinjuku Hotel",
            path: "Trips/shinjuku.md",
            objectId: "obj-2",
            collectionPath: "Trips",
            recordId: "rec-1",
          },
        ],
      },
    ],
    neighbors: [
      {
        id: "chat:th-1",
        kind: "chat" as const,
        title: "Hotel Budget",
        threadId: "th-1",
        via: [
          {
            fromId: "page:obj-1",
            fromTitle: "Tokyo Trip",
            edge: "chat-linked-file" as const,
            direction: "in" as const,
          },
        ],
      },
    ],
    complete: true,
    indexBuilding: false,
    policyDegraded: false,
    mountsCovered: true,
    sharedChannelRowsUncovered: 0,
    truncated: false,
  };
  const searchedIn: string[] = [];
  const searchRead = vi.fn(
    async (operation: { readonly workspace: { readonly workspaceId: string } }) => {
      searchedIn.push(operation.workspace.workspaceId);
      return answer;
    },
  );
  f.dependencies.reads.workspaceSearch = searchRead;
  await f.create().startDesktopCliServer();
  const send = requestThrough(f.options);
  const cli = (cwd: string, ...argv: string[]) => executeCli({ argv, cwd, env: {}, request: send });
  const tools = await import("@dohc/mcp/tools");

  const jsonRun = await cli(
    f.workspace.rootPath,
    "workspace",
    "search",
    "tokyo hotel",
    "--surface",
    "page",
    "--surface",
    "record",
    "--path-prefix",
    "Projects",
    "--limit",
    "5",
    "--no-neighbors",
    "--json",
  );
  expect(jsonRun.exitCode).toBe(0);
  expect(JSON.parse(jsonRun.stdout)).toMatchObject(answer);
  expect(searchRead).toHaveBeenLastCalledWith(
    expect.anything(),
    {
      query: "tokyo hotel",
      surfaces: ["page", "record"],
      pathPrefix: "Projects",
      limit: 5,
      includeNeighbors: false,
    },
    { door: "agent" },
  );
  expect(searchedIn).toEqual([f.workspace.workspaceId]);

  const textRun = await cli(f.workspace.rootPath, "workspace", "search", "tokyo hotel");
  expect(textRun.exitCode).toBe(0);
  expect(textRun.stdout).toContain("[page] Tokyo Trip — Projects/tokyo.md");
  expect(textRun.stdout).toContain("related: → [record] Shinjuku Hotel (wikilink)");
  expect(textRun.stdout).toContain("Connected:");
  expect(textRun.stdout).toContain("[chat] Hotel Budget — th-1");

  const mcpResult = await tools.requestDeclaredTool(
    { root: f.workspace.rootPath, home: "state", request: send },
    "dohc_search_workspace",
    { query: "tokyo hotel", collectionPath: "Trips" },
  );
  expect(mcpResult).toEqual(answer);

  // Mounted received folder under shared-with-me/ is refused before reaching the reader.
  const mountDir = join(f.workspace.rootPath, "shared-with-me", "team-share");
  await mkdir(mountDir, { recursive: true });
  searchRead.mockClear();
  const mountRefused = await cli(mountDir, "workspace", "search", "tokyo");
  expect(mountRefused.exitCode).not.toBe(0);
  expect(searchRead).not.toHaveBeenCalled();

  // Standalone received share is refused before reaching the reader.
  vi.mocked(f.dependencies.sharedViewOf).mockReturnValue(SHARED_VIEW);
  const shareRefused = await cli(f.workspace.rootPath, "workspace", "search", "tokyo");
  expect(shareRefused.exitCode).not.toBe(0);
  expect(searchRead).not.toHaveBeenCalled();
});

it("gives an agent a conflict's review id and both names of its file", async () => {
  const f = fixture(await createTestScratch("dohc-cli-conflict-names-"));
  await f.create().startDesktopCliServer();
  const conflict = { id: "c1", path: "left.md", sourceVersionId: "main", targetVersionId: "main" };
  const side = (path: string) => ({ path, exists: true, contentKind: "text", text: path });
  f.capture.listOpenConflictsPage.mockResolvedValueOnce({
    conflicts: [
      {
        ...conflict,
        base: side("order.md"),
        current: side("left.md"),
        incoming: side("right.md"),
        metadata: { origin: "sync" },
        review: { id: "r1" },
      },
    ],
    nextAfterConflictId: null,
  } as never);
  const request = requestThrough(f.options);
  const cwd = f.workspace.rootPath;
  const argv = ["version", "conflicts", "--json"];
  const { stdout } = await executeCli({ argv, cwd, env: {}, request });
  expect(JSON.parse(stdout).conflicts).toEqual([
    {
      conflictId: "c1",
      path: "left.md",
      incomingPath: "right.md",
      sourceVersionId: "main",
      targetVersionId: "main",
      origin: "sync",
      contentKind: "text",
      currentText: "left.md",
      incomingText: "right.md",
      baseText: "order.md",
      review: { id: "r1" },
    },
  ]);
});

it("tells the CLI and an agent which file stopped a version change", async () => {
  const f = fixture(await createTestScratch("dohc-cli-version-files-"));
  await f.create().startDesktopCliServer();
  const request = requestThrough(f.options);
  const cwd = f.workspace.rootPath;
  const cli = async (...argv: string[]) =>
    await executeCli({ argv: ["version", ...argv], cwd, env: {}, request });
  const { switchVersion } = await import("@dohc/mcp/tools");
  const agentSwitch = (version: string) =>
    switchVersion({ root: cwd, home: "state", request }, { version });

  const version = (id: string, name: string) => ({
    id,
    workspaceId: f.workspace.workspaceId,
    kind: id === "main" ? ("main" as const) : ("named" as const),
    name,
    createdAtMs: 1,
    ...(id === "main" ? {} : { forkPoint: { versionId: "main" } }),
  });
  const versions = [version("main", "Main"), version("draft", "Draft")];
  f.capture.listVersions.mockImplementation(async () => ({
    versions: [...versions],
    activeVersionId: "draft",
  }));
  // A name outside the shapes a path-free reason lets through.
  const path = "Q4 (draft)/held.md";
  const files = [{ path }];
  const open = new VersionFilesError({
    kind: "blocked",
    files: [{ reason: "open", count: 1, files }],
  });
  const left = new VersionFilesError({
    kind: "unwritten",
    files: [{ reason: "old-text", count: 1, files }],
  });

  // A page whose file was gone does not stop the change, and the answer names it.
  f.capture.switchVersion.mockResolvedValueOnce({
    activeVersionId: "main",
    changedFileCount: 1,
    keptPages: ["trip/plan.md"],
  });
  expect(await agentSwitch("Main")).toEqual({
    ok: true,
    version: { id: "main", name: "Main" },
    changedFileCount: 1,
    keptPages: ["trip/plan.md"],
  });

  f.capture.switchVersion.mockRejectedValue(open);
  const refused = versionFilesWords(open.outcome, "Main", "Draft");
  expect(refused).toContain(path);
  expect(await agentSwitch("Main")).toEqual({ ok: false, reason: refused });
  const printed = await cli("switch", "Main");
  expect(printed.exitCode).not.toBe(0);
  expect(printed.stdout + printed.stderr).toContain(refused);

  // A change that kept a page's edits and then stopped still says where they are.
  const keptPages = ["trip/plan.md"];
  const line =
    " “trip/plan.md” has edits that weren't saved to it. They are kept in Notices in dohc.";
  f.capture.switchVersion.mockRejectedValue(Object.assign(open, { keptPages }));
  expect(await agentSwitch("Main")).toEqual({ ok: false, reason: refused + line });
  expect((await cli("switch", "Main")).stderr).toContain(line);
  f.capture.switchVersion.mockRejectedValue(Object.assign(new Error("It broke."), { keptPages }));
  expect(await agentSwitch("Main")).toEqual({ ok: false, reason: `It broke.${line}` });
  delete (open as { keptPages?: string[] }).keptPages;

  // Neither does it matter that the conflicts can't be shown afterwards.
  const conflict = { id: "c1", path: "a.md", contentKind: "text" };
  const side = { ...conflict, text: "x" };
  f.capture.listOpenConflictsPage.mockResolvedValue({
    conflicts: [{ ...conflict, base: side, current: side, incoming: side, metadata: {} }],
    nextAfterConflictId: null,
  } as never);
  const breakRules = async () => {
    await mkdir(join(cwd, ".dohc"), { recursive: true });
    await writeFile(join(cwd, ".dohc", "files.toml"), "[[");
    return { keptPages };
  };
  f.capture.mergeVersionIntoMain.mockImplementation(breakRules as never);
  const merged = await cli("merge", "Draft");
  expect(merged.stderr).toContain("The merge ran, and its conflicts are hidden");
  expect(merged.stderr).toContain(line);
  await rm(join(cwd, ".dohc", "files.toml"));
  f.capture.resolveConflict.mockImplementation(breakRules as never);
  const resolved = await cli("resolve", "c1", "--keep", "current");
  expect(resolved.stderr).toContain("Conflicts are hidden");
  expect(resolved.stderr).toContain(line);
  await rm(join(cwd, ".dohc", "files.toml"));
  f.capture.resolveConflict.mockImplementation((async () => {
    f.capture.listOpenConflictsPage.mockRejectedValueOnce(new Error("The list broke."));
    return { keptPages };
  }) as never);
  expect((await cli("resolve", "c1", "--keep", "current")).stderr).toContain(
    `The list broke.${line}`,
  );

  // The active version is asked for too: its last switch may owe files.
  f.capture.finishVersionSwitch.mockRejectedValue(left);
  expect(await agentSwitch("Draft")).toEqual({
    ok: false,
    reason: versionFilesWords(left.outcome, "Draft", null),
  });
  expect(f.capture.finishVersionSwitch).toHaveBeenLastCalledWith("draft");
});
