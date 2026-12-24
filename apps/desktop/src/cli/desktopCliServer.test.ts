import {
  getShareCopyDetails,
  listLiveDocuments,
  requestDeclaredWriteTool,
  retryKeptEdits,
  saveRecoveryCopy,
  stopAgain as stopAgainTool,
  stopLiveEditing,
  workspaceStatus,
} from "@dohc/mcp/tools";
import { testRoomHome } from "../workspaces/testRoomHome";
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
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directDocumentProjection } from "../workspaces/documentProjection";
import {
  VersionFilesError,
  WORKSPACE_METHOD,
  type VersionedLiveAdapter,
} from "@dohc/workspace-engine-client";
import { executeCli } from "@dohc/cli";
import {
  CLI_PROTOCOL_VERSION,
  cliTransportResponseSchema,
  type CliRequestWithoutToken,
} from "@dohc/cli/protocol";
import { VersionedTextStoreError } from "@dohc/workspace-contracts/engine";
import { createDesktopCliServer } from "./desktopCliServer";
import {
  createAgentRunUndoActions,
  type AgentRunUndoActionDependencies,
} from "../ipc/agentRunUndoActions";
import {
  createWorkspaceVersionActions,
  type WorkspaceVersionActionDependencies,
} from "../ipc/workspaceVersionActions";
import { handleCliRequestLine } from "./cliServer";
import type { CliServerOptions, CliServerHandle } from "./cliServer";
import { versionFilesWords } from "./versionFilesWords";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import type { JoinedSharedChannel, RegistryEntry } from "../workspaces/registryStore";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "../workspaces/workspaceEngineCapture";
import type { DesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import { createChatWrites } from "../workspaces/chatWrites";
import type { AuthoredPathChanges } from "../workspaces/workspaceEngineCapture";
import { readWorkspaceEnginePolicy } from "../workspaces/workspaceEnginePolicyFile";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openLiveDaemonWorkspace } from "../../e2e/helpers/daemonSeed";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import { waitForPathMoments } from "../workspaces/waitForPathMoments";
import { readDeleteRecovery, waitForRecovery } from "../workspaces/workspaceDeleteRecovery";
import { openedLocalState } from "../testing/preparedLocalState";
import type { ShareViewWriteScope } from "../workspaces/shareWriteGate";

type State = Record<string, never>;
type Dependencies = Parameters<typeof createDesktopCliServer<State>>[0];
// What the CLI reads from the engine, plus what the shared History undo and version changes call.
type Capture = NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>> &
  Pick<
    WorkspaceEngineCapture,
    | "planUndoAgentRun"
    | "undoAgentRun"
    | "createVersion"
    | "switchVersion"
    | "finishVersionSwitch"
    | "mergeVersionIntoMain"
    | "updateVersionFromMain"
    | "setVersionArchived"
    | "resolveConflict"
  >;

// A share view of some files, at View.
const SHARED_VIEW: ShareViewWriteScope = { access: "view", ended: false, membership: false };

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
    listMoments:
      vi.fn<NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>>["listMoments"]>(),
    readMoment:
      vi.fn<NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>>["readMoment"]>(),
    listKeptCopies:
      vi.fn<
        NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>>["listKeptCopies"]
      >(),
    saveKeptCopy:
      vi.fn<
        NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>>["saveKeptCopy"]
      >(),
    restoreProtectedCopy: vi.fn<Capture["restoreProtectedCopy"]>(),
    discardProtectedCopy: vi.fn<Capture["discardProtectedCopy"]>(),
    heldNoteChange:
      vi.fn<
        NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>>["heldNoteChange"]
      >(),
    listRetainedCopies:
      vi.fn<
        NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>>["listRetainedCopies"]
      >(),
    deleteRetainedCopies:
      vi.fn<
        NonNullable<
          ReturnType<Dependencies["activity"]["engineCaptureFor"]>
        >["deleteRetainedCopies"]
      >(),
    listVersions: vi.fn<
      NonNullable<ReturnType<Dependencies["activity"]["engineCaptureFor"]>>["listVersions"]
    >(async () => ({ versions: [], activeVersionId: "main" })),
    ...historyPageFields,
    compareVersions: vi.fn<Capture["compareVersions"]>(async () => ({
      files: [],
      nextAfterPath: null,
    })),
    listOpenConflictsPage: vi.fn<Capture["listOpenConflictsPage"]>(async () => ({
      conflicts: [],
      nextAfterConflictId: null,
    })),
    createVersion: vi.fn<Capture["createVersion"]>(async (name) => ({
      versions: [
        {
          id: "created",
          workspaceId: "workspace",
          kind: "named",
          name,
          createdAtMs: 1,
          forkPoint: { versionId: "main" },
        },
      ],
      activeVersionId: "created",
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
    planUndoAgentRun: vi.fn<Capture["planUndoAgentRun"]>(async (agentRunId) => ({
      agentRunId,
      agentName: null,
      planToken: "plan-token",
      truncated: false,
      scannedChanges: 0,
      restorable: [],
      skipped: [],
    })),
    undoAgentRun: vi.fn<Capture["undoAgentRun"]>(async (agentRunId) => ({
      agentRunId,
      correlationId: null,
      truncated: false,
      restored: [],
      skipped: [],
      failed: [],
    })),
  };
  const requestWorkspace = vi.fn(
    async (_root: string, _id: string, method: string, _input: unknown) =>
      method === WORKSPACE_METHOD.searchQueryChatMessagesGranular
        ? { results: [{ threadId: "thread", messageId: null, text: "Title" }], saturated: false }
        : [{ threadId: "thread", messageCount: 2, lastReadSequence: 1 }],
  );
  let currentCapture: Capture | null = capture;
  let daemon: ReturnType<Dependencies["currentDaemon"]> = { requestWorkspace };
  let options!: CliServerOptions;
  const handle: CliServerHandle = {
    socketPath: "socket",
    tokenPath: "token",
    close: vi.fn(async () => undefined),
  };
  const chatWrites = createChatWrites({
    findWorkspace: (id) => rows.get(id) ?? null,
    roomHome: (id) => testRoomHome(rows.get(id) ?? null),
    listRoomShares: async () => undefined,
    currentPathOf: async () => null,
    warmCredentials: async () => undefined,
    currentCredentialGeneration: () => 0,
    currentSessionKey: () => null,
    sessionChanging: () => false,
    currentCredentials: () => null,
    localUserDisplayName: () => "Local name",
    agentDisplayName: async () => "Agent",
    agentIdsToWake: async (_body, dmAgentId) => (dmAgentId === null ? [] : [dmAgentId]),
    localInstallationId: () => "local:device",
    projectChatBookmarks: vi.fn(),
    queueCloudSync: vi.fn(),
    syncSharedChannelsForChatTarget: async () => undefined,
    pushShareViewChat: async () => undefined,
    scanChatDispatch: async () => undefined,
    betweenDispatchScans: (_workspaceId, write) => write(),
    notifyRenderer: () => undefined,
  });
  // The shared History undo, over this fixture's capture. No window is open.
  const agentRunUndoDependencies: AgentRunUndoActionDependencies<never> = {
    requireEngineCapture: async () => {
      if (!currentCapture) throw new Error("No capture in this fixture.");
      return { capture: currentCapture };
    },
    assertWritable: () => undefined,
    localPerson: async () => ({ kind: "human", humanId: "local:test" }),
    localPersonId: () => "person-local",
    savedAgentName: () => undefined,
    windowShows: vi.fn(() => false),
    isCleanWindowSession: () => false,
    queueCloudSync: vi.fn(),
    notifyRenderer: vi.fn(),
    refreshPendingShare: vi.fn(),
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
    agentRunUndo: createAgentRunUndoActions(agentRunUndoDependencies),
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
      planUndoAgentRun: vi.fn(async (_workspace, input: { agentRunId: string }) => ({
        agentRunId: input.agentRunId,
        agentName: null,
        planToken: "plan-token",
        truncated: false,
        scannedChanges: 0,
        restorable: [],
        skipped: [],
      })),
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
    currentDaemon: vi.fn(() => daemon),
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
    chatWrites,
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
    store,
    dispatchStore,
    requestWorkspace,
    handle,
    dependencies,
    agentRunUndoDependencies,
    workspaceVersionDependencies,
    chatWrites,
    create: () => createDesktopCliServer(dependencies),
    options: () => options,
    setCapture: (value: typeof currentCapture) => {
      currentCapture = value;
    },
    setDaemon: (value: typeof daemon) => {
      daemon = value;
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
    const retired = f.authorities.invalidate("workspace");
    await retired;
    await expect(context.stopSync!()).rejects.toThrow(
      "This workspace changed while this ran. Try again.",
    );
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
    const invoke = async (files: CliFileWrite[], actor = "agent", agent?: string) => {
      const line = await handleCliRequestLine(
        JSON.stringify({
          token: "a".repeat(64),
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "fileWrite",
          args: { cwd: root, actor, agent, requestId: "raw", files },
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
  async function setup(configure?: (f: ReturnType<typeof fixture>) => void) {
    const root = await createTestScratch("dohc-cli-file-move-");
    await openedLocalState({ workspaceId: "workspace", rootPath: root });
    const f = fixture(root);
    configure?.(f);
    await f.create().startDesktopCliServer();
    const invoke = async (
      verb: "fileMove" | "fileDelete",
      args: Record<string, unknown>,
      actor = "agent",
    ) => {
      const line = await handleCliRequestLine(
        JSON.stringify({
          token: "a".repeat(64),
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb,
          args: { cwd: root, actor, requestId: "raw", ...args },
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
          attachmentId = f.authorities.currentBinding(f.workspace.workspaceId).attachmentId;
          drained = f.authorities.invalidate(f.workspace.workspaceId);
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
  storage.workspaces.claim({
    workspaceId: "other-workspace",
    ownerUserId: "owner",
    createdAtMs: 1,
  });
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
  storage.createShare({
    share: { ...share, shareId: "foreign", workspaceId: "other-workspace" },
    grant: { ...grant, shareId: "foreign", grantId: "foreign-grant" },
  });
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
  let generation = 1;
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
  const transport = async (input: CliRequestWithoutToken) => {
    const line = await handleCliRequestLine(
      JSON.stringify({ ...input, token: "a".repeat(64) }),
      "a".repeat(64),
      f.options(),
    );
    const response = cliTransportResponseSchema.parse(JSON.parse(line));
    if (!response.ok) throw Error(response.error);
    return response.result;
  };
  const copy = async (door: "cli" | "mcp", shareId = "share", grantId = "grant") => {
    if (door === "mcp")
      return getShareCopyDetails({ root, home: "state", request: transport }, { shareId, grantId });
    const result = await executeCli({
      argv: ["share", "copy", shareId, grantId, "--json"],
      cwd: root,
      env: {},
      request: transport,
    });
    if (!result.stdout) return { ok: false, reason: result.stderr };
    const { schemaVersion: _schemaVersion, ...details } = JSON.parse(result.stdout);
    return details;
  };
  return {
    ...f,
    copy,
    remote,
    relay,
    storage,
    rotate: () => {
      generation++;
    },
    otherAccount: () => {
      credentials = { ...credentials, userId: "stranger" };
    },
  };
}

describe.each(["mcp"] as const)("share copy through %s", (door) => {
  it("returns the owner's exact details without credentials", async () => {
    const f = await shareCopyFixture();
    expect(await f.copy(door)).toEqual({
      status: "active",
      shareCode: "dohc-share:share:https://relay.test",
      browserInvitationUrl: SHARE_WEB_ORIGIN + "/s/edit/grant",
    });
    expect(f.relay.mock.lastCall?.[1]).toBe("/sync/workspace/shares/share/grants/grant/copy");
  });
  it("refuses another account before contacting the relay", async () => {
    const f = await shareCopyFixture();
    f.otherAccount();
    expect(await f.copy(door)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Sign in"),
    });
    expect(f.relay).not.toHaveBeenCalled();
  });
});

// Both agent doors reach the desktop engine's Save recovery copy and Try again
// through the desktop CLI server. The stand-in engine keeps refused edits per
// workspace, as main's own record does. It leaves the incident to the server.
async function keptEditsFixture(options: { engine?: boolean; caller?: string } = {}) {
  const root = await createTestScratch("dohc-cli-kept-edits-");
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, "notes", "plan.md"), "plan");
  await writeFile(join(root, "elsewhere.md"), "elsewhere");
  const cwd = join(root, options.caller ?? "");
  await mkdir(cwd, { recursive: true });
  const f = fixture(root);
  const row = (
    objectId: string,
    path: string,
    incident = "outbox:delivery:0",
    recovery: OwnerLiveQuarantine["recovery"] = "paused",
  ): OwnerLiveQuarantine => ({
    objectId,
    path,
    reason: "invalid-update",
    storedOn: "this-computer",
    incident,
    recovery,
  });
  const kept: Record<string, OwnerLiveQuarantine[]> = {
    workspace: [row("object-plan", "notes/plan.md")],
    other: [row("object-elsewhere", "elsewhere.md")],
  };
  const pending: Record<string, string[]> = {};
  const notSent: Record<string, string[]> = {};
  const save = vi.fn(async (workspace: RegistryEntry, path: string, incident?: string) => {
    const found = kept[workspace.workspaceId]?.find(
      (candidate) =>
        candidate.path === path && (incident === undefined || candidate.incident === incident),
    );
    if (!found)
      throw new Error("dohc has no kept edits for this file now, so there is nothing to save.");
    // A copy of edits the server keeps is confirmed to it, as the desktop engine does.
    if (found.storedOn === "server") found.recovery = "copied";
    return {
      copyPath: path.replace(/\.md$/, " (recovered).md"),
      packagePath: `.dohc/local/live-recovery/${path.replace(/\.md$/, " (recovered).dohc-recovery.json")}`,
      notInNote: 0,
      storedOn: found.storedOn,
      keptEdits: found.storedOn === "server" ? ("copied" as const) : ("kept" as const),
    };
  });
  const retry = vi.fn(async (workspace: RegistryEntry, objectId: string, _incident: string) => {
    const found = kept[workspace.workspaceId]?.find((candidate) => candidate.objectId === objectId);
    if (found?.recovery === "unreadable") return;
    if (
      !found ||
      (found.recovery !== "paused" && !(found.storedOn === "server" && found.recovery === "copied"))
    )
      throw new Error("This document changed. Check where it stands now, then try again.");
    found.recovery = "retrying";
  });
  // Stands in for the window's guarded Stop of the row's document: a not-written release writes the file and its row ends.
  const stoppedIn: string[] = [];
  const stopAgain = vi.fn(
    async (
      operation: { workspace: RegistryEntry },
      again: { path: string; objectId: string; recovery: "not-written" | "stopping" },
    ) => {
      stoppedIn.push(operation.workspace.workspaceId);
      const rows = kept[operation.workspace.workspaceId] ?? [];
      const found = rows.find(
        (candidate) =>
          candidate.objectId === again.objectId &&
          again.recovery === "not-written" &&
          candidate.recovery === "not-written",
      );
      if (found) rows.splice(rows.indexOf(found), 1);
      return { keptEdits: found ? ("recovered" as const) : ("kept" as const) };
    },
  );
  if (options.engine !== false)
    f.dependencies.ownerLiveRecovery = {
      keptEdits: (workspaceId) => kept[workspaceId] ?? [],
      pendingShare: (workspaceId) => pending[workspaceId] ?? [],
      pendingShareWhileOpen: (workspaceId) => notSent[workspaceId] ?? [],
      save,
      retry,
      stopAgain,
    };
  await f.create().startDesktopCliServer();
  const transport = async (input: CliRequestWithoutToken) => {
    const line = await handleCliRequestLine(
      JSON.stringify({ ...input, token: "a".repeat(64) }),
      "a".repeat(64),
      f.options(),
    );
    const response = cliTransportResponseSchema.parse(JSON.parse(line));
    if (!response.ok) throw Error(response.error);
    return response.result;
  };
  const cli = async (...argv: string[]) => {
    const result = await executeCli({
      argv: ["document", ...argv, "--json"],
      cwd,
      env: {},
      request: transport,
    });
    if (!result.stdout) return { ok: false, reason: result.stderr };
    const { schemaVersion: _schemaVersion, ...answer } = JSON.parse(result.stdout);
    return answer;
  };
  const ctx = { root: cwd, home: join(root, "state"), request: transport };
  const doors = {
    cli: {
      list: () => cli("kept-edits"),
      save: (path: string, incident?: string) =>
        incident === undefined
          ? cli("save-recovery-copy", path)
          : cli("save-recovery-copy", path, incident),
      retry: (path: string, incident: string) => cli("retry-kept-edits", path, incident),
      stopAgain: (path: string, incident: string) => cli("stop-again", path, incident),
    },
    mcp: {
      list: async () => {
        const status = await workspaceStatus(ctx);
        return "keptEdits" in status
          ? {
              ok: true,
              keptEdits: status.keptEdits,
              pendingShare: status.pendingShare,
              pendingShareWhileOpen: status.pendingShareWhileOpen,
            }
          : { ok: false, reason: "no keptEdits" };
      },
      save: (path: string, incident?: string) =>
        saveRecoveryCopy(ctx, incident === undefined ? { path } : { path, incident }),
      retry: (path: string, incident: string) => retryKeptEdits(ctx, { path, incident }),
      stopAgain: (path: string, incident: string) => stopAgainTool(ctx, { path, incident }),
    },
  };
  return {
    ...f,
    root,
    cwd,
    ctx,
    transport,
    kept,
    pending,
    notSent,
    row,
    save,
    retry,
    stopAgain,
    stoppedIn,
    doors,
  };
}

describe.each(["mcp"] as const)("kept edits through %s", (door) => {
  it("refuses another workspace's kept edits and a path outside this workspace", async () => {
    const f = await keptEditsFixture();
    expect(await f.doors[door].retry("elsewhere.md", "outbox:delivery:0")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no kept edits"),
    });
    expect(await f.doors[door].save("elsewhere.md")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no kept edits"),
    });
    expect(await f.doors[door].save("../outside.md")).toMatchObject({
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
// A stand-in for the engine's record of who stopped or resumed each document,
// with its rules: a Stop replaces a pending Resume, any other begin over a
// pending change records nothing, and a finish for another change does nothing.
type ChangeAuthorRow =
  | { kind: "person"; personId: string }
  | { kind: "agent"; agentId: string; onBehalfOf: string; depth: number };
function liveChangeRecord() {
  const pending = new Map<
    string,
    { changeId: string; action: "stopped" | "resumed"; path: string; author: ChangeAuthorRow }
  >();
  const last = new Map<
    string,
    { action: "stopped" | "resumed"; atMs: number; author: ChangeAuthorRow }
  >();
  let next = 0;
  const record = {
    begin: vi.fn(
      async (
        _workspace: unknown,
        input: {
          objectId: string;
          path: string;
          action: "stopped" | "resumed";
          author: ChangeAuthorRow;
          before: string;
        },
      ) => {
        const earlier = pending.get(input.objectId);
        if (earlier && !(input.action === "stopped" && earlier.action === "resumed")) return null;
        const changeId = `change-${++next}`;
        pending.set(input.objectId, {
          changeId,
          action: input.action,
          path: input.path,
          author: input.author,
        });
        return { changeId };
      },
    ),
    finish: vi.fn(
      async (
        _workspace: unknown,
        input: { objectId: string; changeId: string; outcome: "applied" | "unrecorded" },
      ) => {
        const change = pending.get(input.objectId);
        if (change?.changeId !== input.changeId) return false;
        pending.delete(input.objectId);
        if (input.outcome === "applied")
          last.set(input.objectId, { action: change.action, atMs: 7, author: change.author });
        return true;
      },
    ),
    list: vi.fn(async (_workspace: unknown, objectIds: readonly string[]) =>
      [...new Set([...objectIds, ...pending.keys()])]
        .filter((objectId) => pending.has(objectId) || last.has(objectId))
        .map((objectId) => ({
          objectId,
          ...(pending.has(objectId) ? { pending: pending.get(objectId)! } : {}),
          ...(last.has(objectId) ? { last: last.get(objectId)! } : {}),
        })),
    ),
  };
  return { record, pending, last };
}

async function liveDocumentsFixture(
  options: {
    caller?: string;
    record?: ReturnType<typeof liveChangeRecord>["record"];
    paused?: "refused" | "failing";
  } = {},
) {
  const f = await keptEditsFixture(options);
  const h = pendingStopHarness("workspace", "notes/plan.md", "object-plan", {
    ownerLiveQuarantines: () => f.kept.workspace ?? [],
    ...(options.paused ? { resumeOwnerLivePause: async () => options.paused! } : {}),
    ...(options.record
      ? {
          liveChanges: options.record,
          person: () => ({ kind: "person" as const, personId: "person-here" }),
        }
      : {}),
  });
  // What the server's answer says about this request: absent like a server without the field.
  const answer: { changed?: boolean } = {};
  const documents: Record<string, unknown>[] = [
    { path: "notes/plan.md", objectId: "object-plan", status: "ready" },
    {
      path: "notes/held.md",
      objectId: "object-held",
      status: "unavailable",
      reason: "conflict-parent-withheld",
    },
  ];
  const retired: Record<string, unknown>[] = [
    { path: "notes/old.md", objectId: "object-old", status: "retired" },
  ];
  h.relay.mockImplementation(async (_credentials, path, init) => {
    expect(path.startsWith("/sync/workspace/live-host")).toBe(true);
    const body =
      init?.body === undefined
        ? undefined
        : (JSON.parse(String(init.body)) as { path: string; objectId?: string });
    if (init?.method === "DELETE")
      return {
        ok: true,
        objectId: body!.objectId,
        path: body!.path,
        status: "retired",
        acceptedCursor: 3,
        ...answer,
      };
    if (init?.method === "POST")
      return {
        ok: true,
        objectId: "object-plan",
        path: body!.path,
        status: "preparing",
        ...answer,
      };
    return path.includes("retired=1")
      ? { ok: true, documents: retired, nextCursor: null }
      : { ok: true, documents };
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
  const transport = async (input: CliRequestWithoutToken) => {
    const line = await handleCliRequestLine(
      JSON.stringify({ ...input, token: "a".repeat(64) }),
      "a".repeat(64),
      f.options(),
    );
    const response = cliTransportResponseSchema.parse(JSON.parse(line));
    if (!response.ok) throw Error(response.error);
    return response.result;
  };
  const cwd = join(f.root, options.caller ?? "");
  const cli = async (...argv: string[]) => {
    const result = await executeCli({
      argv: ["document", ...argv, "--json"],
      cwd,
      env: {},
      request: transport,
    });
    if (!result.stdout) return { ok: false, reason: result.stderr };
    const { schemaVersion: _schemaVersion, ...answer } = JSON.parse(result.stdout);
    return answer;
  };
  const ctx = { root: cwd, home: join(f.root, "state"), request: transport };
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
  return { ...f, h, activity, authors, answer, documents, transport, doors };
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

// Any verb's { ok: false } exits 1: its reason goes to stderr, or with --json
// the whole reply prints, so a script sees the refusal either way.

it("refuses a held change read in a shared view instead of answering that nothing is held", async () => {
  const f = fixture(await createTestScratch("held-change-shared-"));
  const read = vi.fn(async () => null);
  f.dependencies.heldChanges.change = read;
  vi.mocked(f.dependencies.sharedViewOf).mockReturnValue(SHARED_VIEW);
  await f.create().startDesktopCliServer();
  const token = "a".repeat(64);
  const send = async (request: CliRequestWithoutToken) => {
    const response = cliTransportResponseSchema.parse(
      JSON.parse(
        await handleCliRequestLine(JSON.stringify({ ...request, token }), token, f.options()),
      ),
    );
    if (!response.ok) throw new Error(response.error);
    return response.result;
  };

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
// It has no capture; its files resolve through the view's own engine session.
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
  const resolveFiles = vi.fn(
    async ({ targets }: { targets: ({ path: string } | { objectId: string })[] }) => ({
      versionId: "main",
      results: targets.map((target) =>
        "path" in target
          ? target.path === "notes/plan.md"
            ? { status: "found" as const, objectId: "object-share-plan", path: target.path }
            : { status: "absent" as const }
          : target.objectId === "object-share-plan"
            ? { status: "found" as const, objectId: target.objectId, path: "notes/plan.md" }
            : { status: "absent" as const },
      ),
    }),
  );
  f.dependencies.withEngineAdapter = (async (
    _workspace: unknown,
    work: (adapter: VersionedLiveAdapter) => Promise<unknown>,
  ) =>
    await work({
      resolveFiles,
    } as unknown as VersionedLiveAdapter)) as Dependencies["withEngineAdapter"];
  return { ...f, joined, shareView, resolveFiles };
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
  const token = "a".repeat(64);
  const send = async (request: CliRequestWithoutToken) => {
    const response = cliTransportResponseSchema.parse(
      JSON.parse(
        await handleCliRequestLine(JSON.stringify({ ...request, token }), token, f.options()),
      ),
    );
    if (!response.ok) throw new Error(response.error);
    return response.result;
  };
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

it("tells the CLI and an agent which file stopped a version change", async () => {
  const f = fixture(await createTestScratch("dohc-cli-version-files-"));
  await f.create().startDesktopCliServer();
  const token = "a".repeat(64);
  const request = async (sent: CliRequestWithoutToken) => {
    const response = cliTransportResponseSchema.parse(
      JSON.parse(
        await handleCliRequestLine(JSON.stringify({ ...sent, token }), token, f.options()),
      ),
    );
    if (!response.ok) throw new Error(response.error);
    return response.result;
  };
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

  f.capture.switchVersion.mockRejectedValue(open);
  const refused = versionFilesWords(open.outcome, "switch", "Main", "Draft");
  expect(refused).toContain(path);
  expect(await agentSwitch("Main")).toEqual({ ok: false, reason: refused });
  const printed = await cli("switch", "Main");
  expect(printed.exitCode).not.toBe(0);
  expect(printed.stdout + printed.stderr).toContain(refused);

  // The active version is asked for too: its last switch may owe files.
  f.capture.finishVersionSwitch.mockRejectedValue(left);
  expect(await agentSwitch("Draft")).toEqual({
    ok: false,
    reason: versionFilesWords(left.outcome, "switch", "Draft", null),
  });
  expect(f.capture.finishVersionSwitch).toHaveBeenLastCalledWith("draft");

  f.capture.createVersion.mockRejectedValue(open);
  const create = async () => JSON.parse((await cli("create", "Ideas", "--json")).stdout).reason;
  const notCreated = versionFilesWords(open.outcome, "create", "Ideas", "Draft");
  expect(await create()).toBe(notCreated);
  // An open note can stop it before the engine finds the name taken.
  versions.push(version("ideas", "Ideas"));
  expect(await create()).toBe(notCreated);
  open.versionMade = true;
  expect(await create()).toBe(versionFilesWords(open.outcome, "created", "Ideas", "Draft"));
});

it.skipIf(requireEngineBinaryOrSkip().missing)(
  "never tells an agent a save written while its file had a hidden path",
  async () => {
    const rootPath = realpathSync(await createTestScratch("dohc-cli-hidden-save-"));
    const daemon = await openLiveDaemonWorkspace({ workspaceId: "workspace", rootPath });
    const capture = createWorkspaceEngineCapture({
      ...daemon.workspace,
      rustEngineSessions: daemon.sessions,
    });
    try {
      await mkdir(join(rootPath, ".dohc"), { recursive: true });
      await writeFile(
        join(rootPath, ".dohc/files.toml"),
        '[[rule]]\npath = "private/**"\ntracked = false\n',
      );
      // The question opened over the second text, and the file changed since.
      for (const [index, text] of ["Bag\n", "Suitcase\n", "One bag each\n"].entries()) {
        await writeFile(join(rootPath, "plan.txt"), text);
        capture.observeFileEvents([{ path: "plan.txt", operation: "update" }]);
        await waitForPathMoments(capture, "plan.txt", index + 1);
      }
      const db = new DatabaseSync(join(rootPath, ".dohc/engine/engine.db"));
      const side = (name: string, id: string) =>
        `${name}_exists,${name}_path,${name}_object_id,${name}_blob_sha256,${name}_updated_at_ms,${name}_latest_moment_id,${name}_metadata_origin`.concat(
          `|1,'plan.txt',(SELECT object_id FROM moments WHERE moment_id=${id}),(SELECT after_blob_sha256 FROM moments WHERE moment_id=${id}),(SELECT recorded_at_ms FROM moments WHERE moment_id=${id}),${id},'capture'`,
        );
      const [base, mine] = db
        .prepare("SELECT moment_id AS id FROM moments WHERE path='plan.txt' ORDER BY moment_order")
        .all()
        .map(({ id }) => `'${String(id)}'`);
      const sides = [side("base", base!), side("current", mine!), side("incoming", "'theirs'")];
      const theirs = createHash("sha256").update("Small bag\n").digest("hex");
      db.exec(`
        BEGIN;
        INSERT INTO blobs VALUES ('${theirs}',10,'Small bag\n');
        CREATE TEMP TABLE theirs AS SELECT * FROM moments WHERE moment_id=${mine};
        UPDATE theirs SET moment_id='theirs',after_blob_sha256='${theirs}',
          moment_order=(SELECT MAX(moment_order)+1 FROM moments);
        INSERT INTO moments SELECT * FROM theirs;
        INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms)
          VALUES ('workspace','me','epoch','stream',1);
        INSERT INTO replication_log SELECT workspace_id,
          CASE moment_id WHEN 'theirs' THEN 'other' ELSE 'me' END,moment_order,'moment.append',
          json_object('momentId',moment_id,'versionId',version_id,'objectId',object_id),1,
          moment_id='theirs','applied' FROM moments WHERE moment_id IN ('theirs',${mine});
        INSERT INTO conflicts(workspace_id,conflict_id,path,target_version_id,source_version_id,
          created_at_ms,updated_at_ms,status,chosen_from,metadata_origin,
          ${sides.map((columns) => columns.split("|")[0]).join(",")})
          VALUES ('workspace','c1','plan.txt','main','main',1,1,'open','current','sync',
          ${sides.map((columns) => columns.split("|")[1]).join(",")});
        COMMIT;`);
      const f = fixture(rootPath);
      f.capture.listOpenConflictsPage.mockImplementation((after, pair) =>
        capture.listOpenConflictsPage(after, pair),
      );
      const { versions } = await f.create().openCliWorkspace(f.workspace);
      const told = async () => JSON.stringify(await versions!.conflicts());
      expect(await told()).toContain("Suitcase");
      db.exec(`UPDATE moments SET path='private/plan.txt' WHERE moment_id=${mine}`);
      db.close();
      expect(await told()).toContain("One bag each");
      expect(await told()).not.toContain("Suitcase");
    } finally {
      await capture.stop();
      await daemon.close();
    }
  },
  90_000,
);
