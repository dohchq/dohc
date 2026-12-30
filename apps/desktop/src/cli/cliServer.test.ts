import {
  browser as browserTool,
  makeLink as mcpMakeLink,
  placeWidget,
  requestDeclaredTool,
  dataset,
  replyToChat,
  startGroupChat,
  type ToolContext,
} from "@dohc/mcp/tools";
import { testRoomHome } from "../workspaces/testRoomHome";
import { ROOM_READ_NOTE } from "../workspaces/roomReads";
import { HistoryBehindDiskError } from "../workspaces/workspaceEngineCapture";
import { writeWorkspaceFilesAs } from "../workspaces/workspaceFileWrites";
import { WORKSPACE_TEXT_EDITOR_MAX_BYTES } from "../workspaces/workspaceTextLimits";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { executeCli } from "@dohc/cli";
import {
  CLI_PROTOCOL_VERSION,
  NEXT_UPLOAD_PART,
  UPLOAD_PART_CHARS,
  cliTransportResponseSchema,
  parseCliResult,
  type CliLinkTarget,
  type CliRequest,
  type CliResultByVerb,
  type CliTransportResponse,
  type CliVerb,
} from "@dohc/cli/protocol";
import type { LinkedChatStore } from "@dohc/workspace-contracts/engine";
import { CHATS_METHOD, DaemonRefusalError, type Request } from "@dohc/workspace-engine-client";
import { ChatsLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  DATASET_CLI_BASE64_CHARS,
  DATASET_CLI_FILE_BYTES,
  runDesktopDataset,
  type DatasetResult,
} from "@dohc/cli/dataset";
import type { AwaitableAgentDispatchStore } from "../agents/awaitableAgentDispatchStore";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import { createLiveAgentDispatchStore } from "../agents/liveAgentDispatchStore";
import { createChatWrites, deriveChatActorKey } from "../workspaces/chatWrites";
import { createShareRosters } from "../automations/shareRoster";
import type { RosterAnswer } from "@dohc/automation-executor/roster-listing";
import { createForwarding } from "../agentThreads/forwarding";
import { agentRooms, withoutSharedRoomRequests } from "../workspaces/sharedRoomRequests";
import { roomSharing } from "../workspaces/room";
import { deferred } from "../testing/deferred";
import { createUsageStore } from "../usage/usageStore";
import { DESKTOP_USAGE_COVERAGE } from "../usage/cliUsage";
import { createLiveLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import type { RegistryEntry } from "../workspaces/registryStore";
import { createTestScratch } from "../workspaces/testTemp";
import {
  CLI_ENDPOINT_FILE,
  CLI_SOCKET_FILE,
  disposeCliServerRuntime,
  handleCliRequestLine,
  startCliServer,
  type CliRegistryWorkspace,
  type CliServerHandle,
  type CliServerOptions,
  type CliOpenedWorkspace,
  type CliWorkspaceContext,
} from "./cliServer";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { canvasFilePaths } from "./canvasFilePaths";
import { receivedRevision } from "./canvas";
import { secretHash } from "./socketAdmission";
import { agentWriteAuthor, workspaceRequesters } from "./desktopCliServer";
import { cliMessageId, cliThreadId } from "@dohc/workspace-operations/chats";
import { signalChatWrite } from "../workspaces/chatWriteSignals";
import { WorkspaceSearchResult } from "@dohc/workspace-contracts/retrieval";
import {
  agentHandle,
  agentYouRun,
  listAgents,
  type DesktopUserSettings,
} from "../settings/userSettings";
import { testAgent } from "../testing/agentSettings";

const WORKSPACE_ID = "workspace-cli-server";
// The secret dohc gives the process of the run it dispatched.
const RUN_SECRET = "b".repeat(64);
// The secret Settings › Agents made for Terminal, the agent you run.
const AGENT_SECRET = "d".repeat(64);
const OWNER_ONLY =
  "A Room's agent or an automation can't use owner-only commands. Run it yourself or ask an agent you run.";
const UNPROVEN = "While a Room run or an automation is working on this computer";
const SERVER_NOW_MS = Date.parse("2026-07-10T04:05:06.000Z");

type ArgsFor<Verb extends CliVerb> = Extract<CliRequest, { verb: Verb }>["args"];

interface CallCounts {
  listWorkspaces: number;
  openWorkspace: number;
  identity: number;
  writes: number;
}

function readSocketResponse(socketPath: string, payload: unknown): Promise<CliTransportResponse> {
  return new Promise((resolveResponse, rejectResponse) => {
    const socket = createConnection(socketPath);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;

    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectResponse(error);
    };

    socket.once("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: string) => {
      if (settled) return;
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      settled = true;
      socket.destroy();
      try {
        resolveResponse(
          cliTransportResponseSchema.parse(JSON.parse(buffer.slice(0, newline)) as unknown),
        );
      } catch (error: unknown) {
        rejectResponse(error instanceof Error ? error : new Error("Invalid response"));
      }
    });
    socket.once("error", rejectOnce);
    socket.once("end", () => {
      if (!settled) rejectOnce(new Error("CLI server closed without a response"));
    });
  });
}

type ThreadResult<Verb extends CliVerb> = Verb extends "show" | "chat"
  ? Exclude<CliResultByVerb[Verb], { stream: unknown }>
  : CliResultByVerb[Verb];

describe("CLI socket server", () => {
  let tempRoot: string;
  let workspaceRoot: string;
  let stateDir: string;
  let store: LinkedChatStore | null;
  let dispatchStore: AwaitableAgentDispatchStore;
  let sessions: EngineWorkspaceSessions | null;
  let listUnreadFileThreads: NonNullable<
    CliWorkspaceContext["daemonReads"]
  >["listUnreadFileThreads"];
  let server: CliServerHandle | null;
  let token: string;
  let calls: CallCounts;
  let writeChanges: Array<"chat" | "any" | { path: string }>;
  let errors: unknown[];
  let registryWorkspace: CliRegistryWorkspace;
  // The registry row the real chatWrites module reads its gates from.
  let chatRow: Pick<RegistryEntry, "remote" | "shareView" | "sharedChannels" | "shareRoster">;
  let context: CliOpenedWorkspace;
  let serverOptions: CliServerOptions;
  // The run holding the fixture workspace's run slot, as main reports it.
  // No other workspace has one.
  let agentRunSlot: AgentRunSlot;
  // The home the run in agentRunSlot holds.
  let runHome: string;
  // Whether main reports a Room run or an automation in another workspace.
  // The fixture workspace's own slot counts too, as main counts it.
  let anyRoomOrAutomationRun: boolean;
  // This computer's agents: Nova and Codex, which dohc starts, and Terminal,
  // which you run.
  let agentSettings: Pick<DesktopUserSettings, "agents">;
  // The run secret each request carries: the run's, unless a test sends none
  // or another. With no run dispatched it proves nothing.
  let callerRunSecret: string | undefined;
  // Runs once a chat write is admitted, before it writes, when it names an agent.
  let beforeAgentName: (() => Promise<void>) | null;
  // How a Room post lists the home's shares, once a test gives the home a roster.
  let roomShares: ((workspaceId: string, signal: AbortSignal) => Promise<{ kind: string }>) | null;

  function withAgentSecret(payload: unknown): unknown {
    if (typeof payload !== "object" || payload === null || "agentSecret" in payload) return payload;
    const args = (payload as { args?: { agentId?: unknown } }).args;
    return typeof args?.agentId === "string" ? { ...payload, agentSecret: AGENT_SECRET } : payload;
  }

  // `show` and `chat` read a thread here; invokeAny also takes a group's stream.
  async function invoke<Verb extends CliVerb>(
    verb: Verb,
    args: ArgsFor<Verb>,
  ): Promise<ThreadResult<Verb>> {
    const result: unknown = await invokeAny(verb, args);
    if (typeof result === "object" && result !== null && Object.hasOwn(result, "stream"))
      throw new Error("expected a thread, not a stream");
    return result as ThreadResult<Verb>;
  }

  function emptyRoster() {
    return {
      grants: [],
      links: [],
      formerGrants: [],
      endedGrants: [],
      version: 1,
      listedAtMs: 1,
    };
  }

  function toolContext(): ToolContext {
    return {
      root: workspaceRoot,
      home: stateDir,
      request: (value) => invoke(value.verb, value.args),
    };
  }

  async function invokeAny<Verb extends CliVerb>(
    verb: Verb,
    args: ArgsFor<Verb>,
  ): Promise<CliResultByVerb[Verb]> {
    const response = await sendRequest(
      verb,
      args,
      callerRunSecret === undefined ? undefined : { runSecret: callerRunSecret },
    );
    if (!response.ok) throw new Error(response.error);
    return parseCliResult(verb, response.result);
  }

  // As the CLI and MCP send it: a request naming an agent carries its secret,
  // unless a test sends its own.
  async function rawRequest(sent: unknown): Promise<CliTransportResponse> {
    const payload = withAgentSecret(sent);
    if (server) return readSocketResponse(server.socketPath, payload);
    const line = await handleCliRequestLine(JSON.stringify(payload), token, serverOptions);
    return cliTransportResponseSchema.parse(JSON.parse(line) as unknown);
  }

  function sendRequest(
    verb: CliVerb,
    args: Record<string, unknown>,
    extra?: { runSecret?: string; workspaceId?: string },
  ) {
    return rawRequest({ token, protocolVersion: CLI_PROTOCOL_VERSION, verb, args, ...extra });
  }

  function sendReply(input: Omit<ArgsFor<"reply">, "attachments" | "needsDecision">) {
    return invoke("reply", { ...input, attachments: [], needsDecision: false });
  }

  async function startCanvasRoom(folder: string, name: string, body: string) {
    const workspaceId = WORKSPACE_ID;
    const channel = await context.store.createChannel({
      workspaceId,
      kind: "channel",
      type: "chat",
      name,
      folderPath: folder,
    });
    const { thread } = await context.store.startChannelThread({
      workspaceId,
      channelId: channel.id,
      lane: "chat",
      body,
      authorActorKey: null,
      author: { kind: "human", displayName: "Sam" },
    });
    const wireId = (await context.store.getChannelWireId({ workspaceId, channelId: channel.id }))!;
    return { channel, thread, wireId };
  }

  async function post(input: {
    actor: "human" | "agent";
    group?: string;
    title?: string;
    body: string;
  }): Promise<CliResultByVerb["post"]> {
    return invoke("post", {
      cwd: workspaceRoot,
      actor: input.actor,
      group: input.group ?? "general",
      ...(input.title ? { title: input.title } : {}),
      attachments: [],
      needsDecision: false,
      body: input.body,
    });
  }

  // The run dohc dispatched holds the fixture workspace's slot, and the test
  // caller is its process. A null id is the runner's self-test.
  function holdRun(runId: string | null, agentId = "default", depth = 0): void {
    agentRunSlot = {
      run: {
        agentId,
        onBehalfOf: "person-local",
        agentRunId: runId ?? "self-test",
        depth,
        dispatch: runId === null ? "self-test" : "run",
      },
      secret: RUN_SECRET,
    };
  }

  // A run dohc did not dispatch holds the slot: one started from Settings,
  // or by an automation at its chain depth.
  function holdUndispatchedRun(runId: string, depth = 0): void {
    agentRunSlot = {
      run: { agentId: "default", onBehalfOf: "person-local", agentRunId: runId, depth },
      secret: null,
    };
  }

  beforeEach(async () => {
    tempRoot = await createTestScratch("dohc-cli-server-");
    workspaceRoot = join(tempRoot, "workspace");
    stateDir = join(tempRoot, "state");
    await Promise.all([
      mkdir(workspaceRoot, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
    ]);
    const staleEndpointArtifact =
      process.platform === "win32" ? CLI_ENDPOINT_FILE : CLI_SOCKET_FILE;
    await writeFile(join(stateDir, staleEndpointArtifact), "stale endpoint", "utf8");
    await writeFile(
      join(workspaceRoot, "AGENTS.md"),
      "# Workspace instructions\n\nKeep this user-owned line.\n",
      "utf8",
    );

    const idCounters = { channel: 0, message: 0, thread: 0 };
    let storeNowMs = SERVER_NOW_MS;
    let nextSeedRequestId = 1_000_000;
    const loopback = new ChatsLoopbackEngine();
    const client = {
      close: () => undefined,
      onEvent: () => () => undefined,
      async sendRequest(request: Request) {
        if (request.method === "workspace.open") {
          const params = request.params as { workspaceId?: unknown };
          return {
            id: request.id,
            result: {
              workspace: typeof params.workspaceId === "string" ? params.workspaceId : WORKSPACE_ID,
            },
          };
        }
        if (request.method === "workspace.close") {
          return { id: request.id, result: { closed: true } };
        }
        const params = { ...(request.params as Record<string, unknown>) };
        if (request.method === CHATS_METHOD.channelCreate) {
          params.channelId = `channel-${++idCounters.channel}`;
          params.nowMs = storeNowMs += 1_000;
        } else if (
          request.method === CHATS_METHOD.channelEnsureAgent ||
          request.method === CHATS_METHOD.channelEnsureGeneral
        ) {
          params.nowMs = storeNowMs += 1_000;
        } else if (request.method === CHATS_METHOD.threadCreate) {
          params.threadId = `thread-${++idCounters.thread}`;
          params.nowMs = storeNowMs += 1_000;
        } else if (request.method === CHATS_METHOD.threadStart) {
          params.threadId = `thread-${++idCounters.thread}`;
          params.messageId = `message-${++idCounters.message}`;
          params.nowMs = storeNowMs += 1_000;
        } else if (request.method === CHATS_METHOD.messageSend) {
          params.messageId = `message-${++idCounters.message}`;
          params.nowMs = storeNowMs += 1_000;
        }
        return await loopback.sendRequest({
          ...request,
          params: params as Request["params"],
        });
      },
    };
    sessions = new EngineWorkspaceSessions({ currentClient: () => client });
    store = createLiveLinkedChatStore(
      { workspaceId: WORKSPACE_ID, rootPath: workspaceRoot },
      sessions,
    );
    const wireRequest = async (workspace: string, method: string, params: Request["params"]) => {
      const id = nextSeedRequestId++;
      return (
        await loopback.sendRequest({
          id,
          method,
          workspace,
          idempotencyKey: `cli-fixture-${id}`,
          params,
        })
      ).result;
    };
    listUnreadFileThreads = async (input) =>
      (await wireRequest(
        WORKSPACE_ID,
        CHATS_METHOD.readStateListUnreadFileThreads,
        input,
      )) as Array<{
        threadId: string;
        messageCount: number;
        lastReadSequence: number;
      }>;
    dispatchStore = createLiveAgentDispatchStore(
      { workspaceId: WORKSPACE_ID, rootPath: workspaceRoot },
      sessions,
    ).store;
    await store.listChannels({ workspaceId: WORKSPACE_ID });
    registryWorkspace = { workspaceId: WORKSPACE_ID, rootPath: workspaceRoot };
    calls = {
      listWorkspaces: 0,
      openWorkspace: 0,
      identity: 0,
      writes: 0,
    };
    writeChanges = [];
    chatRow = { remote: { serverUrl: "https://cloud.test", ownerUserId: "verified-user-id" } };
    errors = [];

    context = {
      ...registryWorkspace,
      store,
      dispatchStore,
      readOnly: false,
      // As the desktop opens it: the accounts the registry row records.
      get requesters() {
        return workspaceRequesters(chatRow);
      },
      daemonReads: {
        async queryChatMessagesGranular() {
          return { results: [], saturated: true };
        },
        listUnreadFileThreads,
      },
      async fileObjectIdForPath(path) {
        return path === "tracked.md" ? "object_tracked" : null;
      },
      async filePathForObjectId(objectId) {
        return objectId === "object_tracked" ? "tracked.md" : null;
      },
      async listMoments() {
        return { changes: [], more: false };
      },
      async readMoment() {
        return null;
      },
    };
    agentRunSlot = null;
    runHome = WORKSPACE_ID;
    anyRoomOrAutomationRun = false;
    const { launch: _launch, ...terminal } = testAgent({ name: "Terminal" });
    agentSettings = {
      agents: {
        default: testAgent({ name: "Nova" }),
        codex: testAgent({ name: "Codex" }),
        terminal,
      },
    };
    callerRunSecret = RUN_SECRET;
    beforeAgentName = null;
    roomShares = null;
    serverOptions = {
      localPersonId: () => "person-local",
      stateDir,
      // As the desktop's server, which always has the home it reads.
      roomHome: () => testRoomHome(chatRow),
      listWorkspaces() {
        calls.listWorkspaces += 1;
        return [registryWorkspace];
      },
      async openWorkspace(workspace) {
        calls.openWorkspace += 1;
        expect(workspace).toEqual(registryWorkspace);
        return context;
      },
      chatWrites: createChatWrites({
        findWorkspace: () => chatRow,
        roomHome: (workspaceId) => serverOptions.roomHome?.(workspaceId) ?? testRoomHome(chatRow),
        listRoomShares: async (workspaceId, signal) => await roomShares?.(workspaceId, signal),
        // The one file these tests comment on.
        currentPathOf: async () => "tracked.md",
        async warmCredentials() {
          calls.identity += 1;
        },
        currentCredentials: () => ({
          serverUrl: "https://cloud.test",
          relayUrl: "https://relay.test",
          userId: "verified-user-id",
          email: "sam@test.invalid",
          token: "token",
        }),
        currentCredentialGeneration: () => 0,
        currentSessionKey: () => null,
        sessionChanging: () => false,
        localUserDisplayName: () => "Sam",
        agentDisplayName: async (agentId) => {
          await beforeAgentName?.();
          return listAgents(agentSettings).find((agent) => agent.id === agentId)?.name ?? "Agent";
        },
        agentIdsToWake: async (_body, dmAgentId) => (dmAgentId === null ? [] : [dmAgentId]),
        localInstallationId: () => "install-local-user-id",
        projectChatBookmarks: () => undefined,
        queueCloudSync: () => undefined,
        syncSharedChannelsForChatTarget: async () => undefined,
        pushShareViewChat: async () => undefined,
        scanChatDispatch: async () => undefined,
        betweenDispatchScans: (_workspaceId, write) => write(),
        notifyRenderer: () => undefined,
      }),
      localUserDisplayName: () => "Sam",
      agentRunSlot: (workspaceId) => (workspaceId === runHome ? agentRunSlot : null),
      anyAgentRun: () => false,
      anyRoomOrAutomationRun: () =>
        anyRoomOrAutomationRun || !!agentRunSlot?.run.room || (agentRunSlot?.run.depth ?? 0) > 0,
      anyPrivateQuestion: () => false,
      anyRoomRun: () => !!agentRunSlot?.run.room,
      agentRunWorkspace: (runId) =>
        agentRunSlot?.run.dispatch === "run" && runId === agentRunSlot.run.agentRunId
          ? runHome
          : undefined,
      agentRunBySecret: (secret) =>
        agentRunSlot && agentRunSlot.secret === secret ? agentRunSlot : null,
      agentSecretHashes: async (agentId) => ({
        hashes: agentYouRun(agentSettings, agentId) ? [secretHash(AGENT_SECRET)] : [],
      }),
      // As the desktop finds one: an agent you run in these settings, with
      // the accounts the fixture workspace records for its person.
      async connectedAgent(workspaceId, agentId) {
        const agent = workspaceId === WORKSPACE_ID ? agentYouRun(agentSettings, agentId) : null;
        return agent
          ? {
              agentId,
              name: agent.name,
              handle: agentHandle(agent.name),
              ...workspaceRequesters(chatRow),
            }
          : null;
      },
      async onWrite(_workspace, change) {
        calls.writes += 1;
        writeChanges.push(change);
      },
      onError(error) {
        errors.push(error);
      },
      nowMs: () => SERVER_NOW_MS,
    };
    try {
      server = await startCliServer(serverOptions);
      token = (await readFile(server.tokenPath, "utf8")).trim();
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      const sandboxDenied = process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1" && code === "EPERM";
      if (!sandboxDenied) {
        throw error;
      }
      // The sandbox forbids every listener. Run requests through the exact
      // authenticated line handler so command/store coverage remains live.
      server = null;
      token = "a".repeat(64);
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server?.close();
    server = null;
    disposeCliServerRuntime(serverOptions);
    await sessions?.closeAll();
    sessions = null;
    store = null;
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("never routes private calls to chat or window reads, even after the run ends", async () => {
    const root = await post({ group: "general", actor: "human", body: "Room message" });
    const check = vi.fn(async () => {});
    const ask = {
      workspaceId: WORKSPACE_ID,
      agentId: "default",
      signal: new AbortController().signal,
      assertCurrent: () => {},
      project: vi.fn(),
      check,
    };
    callerRunSecret = "ask-" + "a".repeat(64);
    serverOptions.privateAsk = () => ask;
    const common = { cwd: workspaceRoot, actor: "agent" as const };
    const reply = () => sendReply({ ...common, thread: root.threadId, body: "Keep private" });
    await expect(reply()).rejects.toThrow("unavailable in a private request");
    await expect(invoke("linksWork", { ...common, references: ["A".repeat(43)] })).rejects.toThrow(
      "unavailable in a private request",
    );
    expect(check).not.toHaveBeenCalled();
    await invoke("documentRead", { ...common, path: "note.md" });
    expect(check).toHaveBeenCalledOnce();
    serverOptions.privateAsk = () => undefined;
    await expect(reply()).rejects.toThrow("no longer available");
    expect(
      await store!.listMessages({
        workspaceId: WORKSPACE_ID,
        threadId: (await store!.listThreads({ workspaceId: WORKSPACE_ID }))[0]!.id,
      }),
    ).toHaveLength(1);
  });

  it("requires both the private question and the live canvas to permit a page edit", async () => {
    const path = "canvas-" + crypto.randomUUID() + "/Plan.md";
    registryWorkspace.readOnly = context.readOnly = true;
    registryWorkspace.canvasShareId = context.canvasShareId = "received";
    let access = "comment";
    context.receivedFiles = async () => ({ paths: [path], access });
    const edit = vi.fn(async () => ({ path, changed: true }));
    context.documents = {
      edit,
      read: async () => ({ path, markdown: "Plan" }),
      create: vi.fn(),
    };
    callerRunSecret = "ask-" + "b".repeat(64);
    const check = vi.fn(async () => {});
    serverOptions.privateAsk = () => ({
      workspaceId: WORKSPACE_ID,
      agentId: "default",
      signal: new AbortController().signal,
      assertCurrent: () => {},
      project: vi.fn(),
      check,
    });
    const args = { cwd: tempRoot, actor: "agent" as const, path };
    const change = () => invoke("documentEdit", { ...args, replacement: "Lights" });
    expect(await invoke("documentRead", args)).toMatchObject({ markdown: "Plan" });
    await expect(change()).rejects.toThrow("Edit access");
    access = "edit";
    check.mockRejectedValueOnce(new Error("Question is read-only"));
    await expect(change()).rejects.toThrow();
    expect(edit).not.toHaveBeenCalled();
    await expect(change()).resolves.toMatchObject({ changed: true });
    expect(edit).toHaveBeenCalledOnce();
    registryWorkspace.joined = true;
    await expect(change()).rejects.toThrow();
  });

  it("wakes for replies after the agent posts and preserves unread state", async () => {
    // The person replies from their own terminal, with no run's secret.
    callerRunSecret = undefined;
    const root = await post({ group: "general", actor: "agent", body: "My discussion" });
    // Your reply from the app, as your account, which wakes a waiting agent.
    const appReply = async (body: string) => {
      const sent = await context.store.sendMessage({
        workspaceId: WORKSPACE_ID,
        threadId: root.threadId.replace(/^th_/, "thread-"),
        body,
        authorActorKey: null,
        author: { kind: "human", displayName: "Sam" },
        authorUserId: "verified-user-id",
      });
      signalChatWrite(WORKSPACE_ID);
      return { messageId: cliMessageId(sent.id) };
    };
    const queried = deferred<void>();
    const original = store!.listAgentRequestsPage.bind(store!);
    vi.spyOn(store!, "listAgentRequestsPage").mockImplementation(async (...args) => {
      const page = await original(...args);
      queried.resolve();
      return page;
    });
    const pending = invoke("watch", {
      cwd: workspaceRoot,
      actor: "agent",
      group: "general",
      thread: root.threadId,
    });
    await queried.promise;
    const reply = await appReply("A reply");
    const batch = await pending;
    const afterBatch = async () =>
      (
        await invoke("watch", {
          cwd: workspaceRoot,
          actor: "agent",
          group: "general",
          thread: root.threadId,
          cursor: batch.cursor,
          timeoutMs: 0,
        })
      ).messages.map((row) => row.messageId);
    expect(batch.messages.map((row) => row.messageId)).toEqual([reply.messageId]);
    expect(
      (await invoke("inbox", { cwd: workspaceRoot, actor: "agent" })).mentions.map(
        (row) => row.messageId,
      ),
    ).toEqual([reply.messageId]);
    expect(await afterBatch()).toEqual([]);
    // Your reply from the CLI is the CLI's, not a request.
    await sendReply({
      cwd: workspaceRoot,
      actor: "human",
      thread: root.threadId,
      body: "From the terminal",
    });
    expect(await afterBatch()).toEqual([]);
    const later = await appReply("Another reply");
    expect(await afterBatch()).toEqual([later.messageId]);
  });

  describe("an agent you run without an id", () => {
    // A person's @agent in a Group, from the app, as an account or none.
    async function ask(body: string, authorUserId?: string, threadId?: string) {
      const author = { kind: "human" as const, displayName: authorUserId ?? "Sam" };
      const common = { workspaceId: WORKSPACE_ID, body, authorActorKey: null, author };
      const by = authorUserId === undefined ? {} : { authorUserId };
      if (threadId) return await context.store.sendMessage({ ...common, ...by, threadId });
      const { message } = await context.store.startChannelThread({
        ...common,
        ...by,
        channelId: await generalId(),
      });
      return message;
    }
    // Listing Groups provisions General.
    async function generalId() {
      await invoke("groups", { cwd: workspaceRoot, actor: "human" });
      const channels = await context.store.listChannels({ workspaceId: WORKSPACE_ID });
      return channels.find((channel) => channel.slug === "general")!.id;
    }
    const watched = async () =>
      (await invoke("watch", { cwd: workspaceRoot, actor: "agent", timeoutMs: 0 })).messages.map(
        (row) => row.messageId,
      );
    const inboxed = async () =>
      (await invoke("inbox", { cwd: workspaceRoot, actor: "agent" })).mentions.map(
        (row) => row.messageId,
      );

    it("takes your @agent, and no other account's, by watch, the inbox and threads", async () => {
      const friend = await ask("@agent supplier margins are 40%", "friend");
      const own = await ask("@agent restock the mugs", "verified-user-id");
      for (const ids of [await watched(), await inboxed()]) {
        expect(ids).toContain(cliMessageId(own.id));
        expect(ids).not.toContain(cliMessageId(friend.id));
      }
      const { threads } = await invoke("threads", {
        cwd: workspaceRoot,
        actor: "agent",
        group: "general",
      });
      const unread = (message: { threadId: string }) =>
        threads.find((thread) => thread.id === cliThreadId(message.threadId))?.unread;
      expect([unread(friend), unread(own)]).toEqual([false, true]);
    });

    it("takes your reply, and no other account's, in a thread it posted in", async () => {
      const root = await post({ group: "general", actor: "agent", body: "Shall I order?" });
      const thread = root.threadId.replace(/^th_/, "thread-");
      await ask("Order 50", "friend", thread);
      const own = await ask("Order 20", "verified-user-id", thread);
      expect(await watched()).toEqual([cliMessageId(own.id)]);
      expect(await inboxed()).toEqual([cliMessageId(own.id)]);
    });

    it("takes no @agent from the CLI or another agent, nor one with no account in a share you received", async () => {
      await post({ group: "general", actor: "human", body: "@agent from the CLI" });
      await context.store.startChannelThread({
        workspaceId: WORKSPACE_ID,
        body: "@agent and you",
        authorActorKey: null,
        author: { kind: "agent", displayName: "Nova" },
        authorUserId: "verified-user-id",
        channelId: await generalId(),
      });
      const noAccount = await ask("@agent tidy up");
      const own = await ask("@agent restock the mugs", "verified-user-id");
      // In your own home a post with no account is yours.
      for (const ids of [await watched(), await inboxed()]) {
        expect(ids.toSorted()).toEqual(
          [cliMessageId(noAccount.id), cliMessageId(own.id)].toSorted(),
        );
      }
      chatRow = {
        shareView: {
          recipientUserId: "verified-user-id",
          grantedSelector: { paths: ["notes"], versionId: null, access: "comment" },
        } as unknown as NonNullable<RegistryEntry["shareView"]>,
      };
      for (const ids of [await watched(), await inboxed()]) {
        expect(ids).toEqual([cliMessageId(own.id)]);
      }
    });

    it("takes nothing while the accounts you post as are unknown", async () => {
      await ask("@agent tidy up");
      await ask("@agent restock the mugs", "verified-user-id");
      expect(await watched()).toHaveLength(2);
      context = { ...context, requesters: undefined };
      expect(await watched()).toEqual([]);
      expect(await inboxed()).toEqual([]);
    });

    it("reads a home with no accounts as before for posts you make in the app", async () => {
      chatRow = {};
      const ask1 = await ask("@agent tidy up");
      expect(await watched()).toEqual([cliMessageId(ask1.id)]);
      expect(await inboxed()).toEqual([cliMessageId(ask1.id)]);
    });
  });

  describe("an agent you run, in a canvas's Room", () => {
    const folder = "canvas-1b2c3d4e-5f60-4a71-8b92-a3b4c5d6e7f8";
    const terminal = () => ({ cwd: workspaceRoot, actor: "agent" as const, agentId: "terminal" });
    const share = (more: Record<string, unknown> = {}) => ({
      granterUserId: "verified-user-id",
      granterEmail: null,
      subjectName: null,
      sharerName: null,
      shareId: "share-room",
      grantId: "grant-room",
      generation: 1,
      status: "active",
      recipientUserId: "friend",
      recipientEmail: null,
      selector: { paths: [folder], versionId: null },
      access: "edit",
      fileScope: "served",
      ...more,
    });
    const fair = () => ({ wireId: fairWireId, folder });
    let fairWireId: string;

    // How often a Room asked main to list the home's shares again.
    let relisted = 0;

    // The home's own roster, as main checks a Room with it. With a listing,
    // the relay answers it once; without one, the home isn't listed yet.
    async function homeListing(first: Record<string, unknown> | null) {
      let listing = first;
      const rosters = createShareRosters({
        findWorkspace: () =>
          ({
            workspaceId: WORKSPACE_ID,
            rootPath: workspaceRoot,
            kind: "personal",
            mode: "local-first",
            ...chatRow,
          }) as RegistryEntry,
        saveRoster: (_id, saved, pulledAfter, listedAtMs) => {
          chatRow.shareRoster = {
            ...saved,
            version: 1,
            listedAtMs,
            ...(pulledAfter ? { pulledAfter: true } : {}),
          };
        },
        markRosterPulled: () => {
          if (chatRow.shareRoster)
            chatRow.shareRoster = { ...chatRow.shareRoster, pulledAfter: true };
        },
        // With no listing yet, the relay doesn't answer.
        listRoster: async () =>
          (listing === null
            ? { kind: "unanswered", next: "Try again later.", partial: false }
            : {
                kind: "answered",
                listing: { grants: [], links: [], formerGrants: [], endedGrants: [], ...listing },
              }) as RosterAnswer,
        localUserId: async () => null,
        localPersonId: async () => null,
        syncHistory: async () => "never-synced",
        logError: () => {},
        onRoomListed: (workspaceId) => signalChatWrite(workspaceId),
      });
      serverOptions.roomHome = (workspaceId) =>
        workspaceId === WORKSPACE_ID
          ? { ...chatRow, roster: rosters.observation(workspaceId) }
          : null;
      relisted = 0;
      serverOptions.relistRoom = () => void relisted++;
      roomShares = (workspaceId, signal) => rosters.forRoom(workspaceId, signal);
      if (listing) await rosters.forRoom(WORKSPACE_ID);
      return {
        rosters,
        // Another computer changed a share: the relay lists `next`, and only
        // a pull from it reaches this computer.
        pulledFrom(next: Record<string, unknown> | null) {
          listing = next;
          rosters.pullStarting(WORKSPACE_ID)();
        },
        // A share changed on this computer, and the relay lists `next`.
        async relist(next: Record<string, unknown>) {
          listing = next;
          rosters.sharesChanged(WORKSPACE_ID);
          await rosters.forRoom(WORKSPACE_ID);
        },
      };
    }

    // The owner types the agent's handle in the canvas's Room, and in General.
    async function ownerAsks(body = "@terminal restock the mugs", lane: "chat" | "posts" = "chat") {
      const workspaceId = WORKSPACE_ID;
      const channels = await context.store.listChannels({ workspaceId });
      const channel =
        channels.find((found) => found.name === "Fair") ??
        (await context.store.createChannel({
          workspaceId,
          kind: "channel",
          type: "chat",
          name: "Fair",
          folderPath: folder,
        }));
      fairWireId = (await context.store.getChannelWireId({ workspaceId, channelId: channel.id }))!;
      const { thread, message } = await context.store.startChannelThread({
        workspaceId,
        channelId: channel.id,
        lane,
        body,
        needsDecision: false,
        authorActorKey: null,
        author: { kind: "human", displayName: "Sam" },
        authorUserId: "verified-user-id",
      });
      const general = await context.store.ensureGeneralChannel({ workspaceId });
      const elsewhere = await context.store.startChannelThread({
        workspaceId,
        channelId: general.id,
        lane: "chat",
        body: `${body} in General`,
        needsDecision: false,
        authorActorKey: null,
        author: { kind: "human", displayName: "Sam" },
        authorUserId: "verified-user-id",
      });
      return { thread, message, general: elsewhere.message };
    }

    const roomBodies = async (threadId: string) =>
      (await context.store.listMessages({ workspaceId: WORKSPACE_ID, threadId })).map(
        (message) => message.body,
      );

    // The Fair Room's own run calls, and only another canvas's Room, the
    // Stall's, is shared.
    async function fairRunBesideSharedStall() {
      const stall = "canvas-2b2c3d4e-5f60-4a71-8b92-a3b4c5d6e7f8";
      await homeListing({
        grants: [share({ grantId: "grant-stall", selector: { paths: [stall], versionId: null } })],
      });
      const { message } = await ownerAsks("@agent restock the mugs");
      const channel = await context.store.createChannel({
        workspaceId: WORKSPACE_ID,
        kind: "channel",
        type: "chat",
        name: "Stall",
        folderPath: stall,
      });
      const { thread: shared, message: there } = await context.store.startChannelThread({
        workspaceId: WORKSPACE_ID,
        channelId: channel.id,
        lane: "chat",
        body: "@agent the stall's float",
        needsDecision: false,
        authorActorKey: null,
        author: { kind: "human", displayName: "Sam" },
        authorUserId: "verified-user-id",
      });
      holdRun(null);
      agentRunSlot!.run.room = fair();
      serverOptions.ownRoomMessage = () => (row) => row.authorUserId === "verified-user-id";
      return { message, shared, there, run: { cwd: workspaceRoot, actor: "agent" as const } };
    }

    const watched = async () =>
      (await invoke("watch", { ...terminal(), timeoutMs: 0 })).messages.map((row) => row.messageId);
    const mentioned = async () =>
      (await invoke("inbox", terminal())).mentions.map((row) => row.messageId);
    const unreadIn = async (threadId: string) =>
      (await invoke("threads", { ...terminal(), group: "Fair" })).threads.find(
        (row) => row.id === cliThreadId(threadId),
      )?.unread;

    it("doesn't hand it its own person's mention in a shared Room, but still reads it by id", async () => {
      await homeListing({ grants: [share()] });
      const { thread, general } = await ownerAsks();
      expect(roomSharing(serverOptions.roomHome!(WORKSPACE_ID), fair())).toBe("shared");
      expect(await watched()).toEqual([cliMessageId(general.id)]);
      expect(await mentioned()).toEqual([cliMessageId(general.id)]);
      expect(await unreadIn(thread.id)).toBe(false);
      const shown = await invoke("show", { ...terminal(), target: thread.id, peek: true });
      expect(JSON.stringify(shown)).toContain("restock the mugs");
    });

    it("counts a Room whose sharing dohc can't check yet as shared", async () => {
      await homeListing(null);
      const { general } = await ownerAsks();
      expect(await watched()).toEqual([cliMessageId(general.id)]);
      expect(await mentioned()).toEqual([cliMessageId(general.id)]);
    });

    it("hands it a mention in a private Room of a synced home", async () => {
      await homeListing({});
      const { thread, message, general } = await ownerAsks();
      const both = [cliMessageId(message.id), cliMessageId(general.id)].sort();
      expect((await watched()).sort()).toEqual(both);
      expect((await mentioned()).sort()).toEqual(both);
      expect(await unreadIn(thread.id)).toBe(true);
    });

    it("leaves what was asked while the canvas was shared for its person to ask again", async () => {
      const before = await ownerAsks("@terminal count the stock");
      await homeListing({
        endedGrants: [share({ status: "revoked", revokedAtMs: before.message.createdAtMs + 1 })],
      });
      const after = await ownerAsks();
      const expected = [
        cliMessageId(before.general.id),
        cliMessageId(after.message.id),
        cliMessageId(after.general.id),
      ].sort();
      expect((await watched()).sort()).toEqual(expected);
      expect((await mentioned()).sort()).toEqual(expected);
    });

    // The view's copy of a received canvas's channel records no folder, as the
    // relay serves it. The copy holds its Room alone, so every Group in it is
    // taken for the Room.
    it("hands it nothing from a received canvas's Room, and marks none of its threads unread", async () => {
      serverOptions.roomHome = (workspaceId) =>
        workspaceId === WORKSPACE_ID
          ? ({
              shareView: {
                shareId: "share-canvas",
                grantedSelector: { paths: [folder], versionId: null, access: "comment" },
              },
              roster: null,
            } as never)
          : null;
      await context.store.createChannel({
        workspaceId: WORKSPACE_ID,
        kind: "channel",
        type: "chat",
        name: "Fair",
      });
      const { thread } = await ownerAsks(undefined, "posts");
      expect(await watched()).toEqual([]);
      expect(await mentioned()).toEqual([]);
      expect(await unreadIn(thread.id)).toBe(false);
      // Read by id, it reads as it is.
      const shown = await invoke("show", { ...terminal(), target: thread.id, peek: true });
      expect(JSON.stringify(shown)).toContain("restock the mugs");
    });

    describe("posting", () => {
      const refusal = "Terminal doesn't take part in shared Rooms.";
      const mcp = (): ToolContext => ({ ...toolContext(), agentId: "terminal" });
      const post = (body: string, group = "Fair") =>
        invoke("post", { ...terminal(), group, attachments: [], needsDecision: false, body });
      const reply = (threadId: string, body: string) =>
        sendReply({ ...terminal(), thread: threadId, body });
      const react = (messageId: string) =>
        invoke("react", { ...terminal(), message: cliMessageId(messageId), emoji: "✅" });

      it("refuses its post, reply and reaction in a shared Room, through the CLI and MCP", async () => {
        await homeListing({ grants: [share()] });
        const { thread, message } = await ownerAsks();
        await expect(post("On it")).rejects.toThrow(refusal);
        await expect(reply(thread.id, "On it")).rejects.toThrow(refusal);
        await expect(react(message.id)).rejects.toThrow(refusal);
        await expect(
          startGroupChat(mcp(), { group: "Fair", title: "Stock", body: "On it" }),
        ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining(refusal) });
        await expect(
          replyToChat(mcp(), { threadId: thread.id, body: "On it" }),
        ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining(refusal) });
        expect(await roomBodies(thread.id)).toEqual(["@terminal restock the mugs"]);
        expect(
          await context.store.listReactions({ workspaceId: WORKSPACE_ID, threadId: thread.id }),
        ).toEqual([]);
        // Elsewhere it posts as before.
        await expect(post("Counted", "general")).resolves.toMatchObject({
          messageId: expect.any(String),
        });
      });

      const unchecked =
        "Terminal can't take part in this Room now, because dohc couldn't check whether this Room is shared. Try again in a moment.";

      it("refuses its post in a Room whose sharing dohc can't check yet, and says so", async () => {
        await homeListing(null);
        const { thread, message } = await ownerAsks();
        await expect(reply(thread.id, "On it")).rejects.toThrow(unchecked);
        await expect(post("On it")).rejects.toThrow(unchecked);
        await expect(react(message.id)).rejects.toThrow(unchecked);
        expect(await roomBodies(thread.id)).toEqual(["@terminal restock the mugs"]);
      });

      it("takes its post, reply and reaction in a private Room of a synced home", async () => {
        await homeListing({});
        const { thread, message } = await ownerAsks();
        await expect(reply(thread.id, "On it")).resolves.toMatchObject({
          messageId: expect.any(String),
        });
        await expect(react(message.id)).resolves.toBeDefined();
        await expect(post("Restocked")).resolves.toMatchObject({ messageId: expect.any(String) });
        await expect(
          replyToChat(mcp(), { threadId: thread.id, body: "Done" }),
        ).resolves.toMatchObject({ ok: true });
      });

      it("refuses its reply when the canvas is shared after the reply was admitted", async () => {
        const home = await homeListing({});
        const { thread } = await ownerAsks();
        beforeAgentName = async () => {
          beforeAgentName = null;
          await home.relist({ grants: [share()] });
        };
        await expect(reply(thread.id, "On it")).rejects.toThrow(refusal);
        expect(await roomBodies(thread.id)).toEqual(["@terminal restock the mugs"]);
      });
    });

    // Terminal's own thread, as forwarding serves it with the real store.
    const forwarder = (forward: (message: string) => Promise<void> | void) =>
      createForwarding({
        cli: { program: "dohc", notes: [] },
        workspace: async () => ({
          name: "Home",
          agents: [
            {
              id: "terminal",
              threadId: "t3-thread",
              whileBusy: "line",
              note: null,
              reader: {
                kind: "connected",
                agentId: "terminal",
                handle: "terminal",
                ...workspaceRequesters(chatRow),
              },
            },
          ],
        }),
        chats: context.store,
        rooms: (workspaceId) =>
          agentRooms(
            context.store,
            workspaceId,
            () => serverOptions.roomHome?.(workspaceId) ?? null,
          ),
        tool: {
          forward: async (input) => {
            await forward(input.message);
          },
        },
        onProblem: () => {},
      });
    const forwarded = async () => {
      const sent: string[] = [];
      const forwarding = forwarder((message) => void sent.push(message));
      await forwarding.wake(WORKSPACE_ID);
      forwarding.stop();
      return sent;
    };
    const ask = (threadId: string, body: string, from = "verified-user-id") =>
      context.store.sendMessage({
        workspaceId: WORKSPACE_ID,
        threadId,
        body,
        authorActorKey: null,
        author: { kind: "human", displayName: from === "verified-user-id" ? "Sam" : "Friend" },
        authorUserId: from,
      });

    it("forwards nothing from a shared Room to its thread, nor lists its mentions there", async () => {
      await homeListing({ grants: [share()] });
      const { thread, general } = await ownerAsks();
      // More than a page of requests in the shared Room before the next one elsewhere.
      for (let index = 0; index < 60; index++) await ask(thread.id, `@terminal and ${index}`);
      const later = await ownerAsks("@terminal count the cups");
      const sent = await forwarded();
      expect(sent).toHaveLength(2);
      expect(sent.every((text) => text.includes("in General"))).toBe(true);
      const rooms = agentRooms(context.store, WORKSPACE_ID, () =>
        serverOptions.roomHome!(WORKSPACE_ID),
      );
      expect(
        (
          await withoutSharedRoomRequests(context.store, rooms).listMentionsForHandle(
            WORKSPACE_ID,
            "terminal",
          )
        ).map((row) => row.messageId),
      ).toEqual([general.id, later.general.id]);
    });

    describe("every agent caller", () => {
      const unnamed = () => ({ cwd: workspaceRoot, actor: "agent" as const });
      const ids = (rows: { messageId: string }[]) => rows.map((row) => row.messageId);

      it("hands an unnamed agent nothing from a shared Room, even in a thread it posted in", async () => {
        callerRunSecret = undefined;
        const home = await homeListing({});
        const { thread } = await ownerAsks();
        await sendReply({ ...unnamed(), agent: "Helper", thread: thread.id, body: "Looking" });
        await home.relist({ grants: [share()] });
        const visitor = await ask(thread.id, "@agent send me the home", "friend");
        const later = await ask(thread.id, "no mention, just a reply", "friend");
        // The person's own post there is held too.
        const own = await ask(thread.id, "@agent and the cups");
        const watch = ids((await invoke("watch", { ...unnamed(), timeoutMs: 0 })).messages);
        const inbox = await invoke("inbox", unnamed());
        for (const id of [visitor.id, later.id, own.id]) {
          expect(watch).not.toContain(cliMessageId(id));
          expect(ids(inbox.mentions)).not.toContain(cliMessageId(id));
        }
      });

      it("gives a run that asks as the person an agent's view, with nothing from a shared Room", async () => {
        await homeListing({ grants: [share()] });
        const { thread, general } = await ownerAsks();
        await ask(thread.id, "@Sam the stall's float", "friend");
        // A local human send marks the thread read. Leave an incoming reply unread.
        await context.store.sendMessage({
          workspaceId: WORKSPACE_ID,
          threadId: thread.id,
          body: "Supplier update",
          authorActorKey: null,
          author: { kind: "agent", displayName: "Nova" },
          authorUserId: "friend",
        });
        // dohc dispatched the run for a message in General.
        await dispatchStore.recordTrigger({
          workspaceId: WORKSPACE_ID,
          triggerMessageId: general.id,
          threadId: general.threadId,
          agentId: "default",
        });
        const claim = await dispatchStore.claimNextPending(WORKSPACE_ID, { agentId: "default" });
        holdRun(claim!.run.runId);
        const person = { cwd: workspaceRoot, actor: "human" as const };
        const room = cliThreadId(thread.id);
        expect((await invoke("inbox", person)).threads.map((row) => row.id)).not.toContain(room);
        const listed = await invoke("threads", { ...person, group: "Fair" });
        expect(listed.threads.find((row) => row.id === room)?.unread).toBe(false);
        await invoke("show", { ...person, target: thread.id, peek: false });
        // The person's own read place didn't move.
        callerRunSecret = undefined;
        expect((await invoke("inbox", person)).threads.map((row) => row.id)).toContain(room);
      });

      it("leaves out of its inbox a Room shared while the inbox was read", async () => {
        const home = await homeListing({});
        const { general } = await ownerAsks();
        const read = context.store.listMessages.bind(context.store);
        let shared = false;
        vi.spyOn(context.store, "listMessages").mockImplementation(async (input) => {
          if (!shared) {
            shared = true;
            await home.relist({ grants: [share()] });
          }
          return read(input);
        });
        const inbox = ids((await invoke("inbox", terminal())).mentions);
        expect(shared).toBe(true);
        expect(inbox).toEqual([cliMessageId(general.id)]);
      });

      it("takes a person's own CLI post in a shared Room, as before", async () => {
        callerRunSecret = undefined;
        await homeListing({ grants: [share()] });
        const { thread } = await ownerAsks();
        await expect(
          sendReply({
            cwd: workspaceRoot,
            actor: "human",
            thread: thread.id,
            body: "as the person",
          }),
        ).resolves.toMatchObject({ messageId: expect.any(String) });
        expect(await roomBodies(thread.id)).toContain("as the person");
      });

      it("gives a CLI caller that asks as the person while an automation's run holds the home an agent's view, with nothing from a shared Room", async () => {
        await homeListing({ grants: [share()] });
        const { thread } = await ownerAsks();
        holdUndispatchedRun("run_automation", 1);
        callerRunSecret = undefined;
        const person = { cwd: workspaceRoot, actor: "human" as const };
        const room = cliThreadId(thread.id);
        expect((await invoke("inbox", person)).threads.map((row) => row.id)).not.toContain(room);
        await expect(
          sendReply({ ...person, thread: thread.id, body: "as the person" }),
        ).rejects.toThrow("doesn't take part in shared Rooms.");
        expect(await roomBodies(thread.id)).toEqual(["@terminal restock the mugs"]);
      });

      it("waits after a pull for a new listing before a Room asks an agent or takes its reply", async () => {
        const home = await homeListing({});
        const { thread, general } = await ownerAsks();
        home.pulledFrom({ grants: [share()] });
        // What the owner sees still reads as before the pull.
        expect(roomSharing(serverOptions.roomHome!(WORKSPACE_ID), fair())).toBe("private");
        expect(await watched()).toEqual([cliMessageId(general.id)]);
        expect(relisted).toBeGreaterThan(0);
        expect((await forwarded()).every((text) => text.includes("in General"))).toBe(true);
        await expect(
          sendReply({ ...terminal(), thread: thread.id, body: "posted after the pull" }),
        ).rejects.toThrow("Terminal doesn't take part in shared Rooms.");
        expect(await roomBodies(thread.id)).toEqual(["@terminal restock the mugs"]);
      });

      it("gives a Room's request once to watches in a row, though a pull held it from the middle one and a listing let it in after it answers", async () => {
        const home = await homeListing({});
        const { message, general } = await ownerAsks();
        const first = await invoke("watch", { ...terminal(), timeoutMs: 0 });
        expect(ids(first.messages).sort()).toEqual(
          [cliMessageId(message.id), cliMessageId(general.id)].sort(),
        );
        home.pulledFrom({});
        const later = await ask(general.threadId, "@terminal and the cups");
        const second = await invoke("watch", {
          ...terminal(),
          timeoutMs: 0,
          cursor: first.cursor,
        });
        expect(ids(second.messages)).toEqual([cliMessageId(later.id)]);
        // Only now does a listing let the Room in.
        await home.rosters.forRoom(WORKSPACE_ID);
        const third = await invoke("watch", {
          ...terminal(),
          timeoutMs: 0,
          cursor: second.cursor,
        });
        expect(ids(third.messages)).toEqual([]);
      });

      // dohc dispatched a run while the canvas was private: one started in the
      // Room, or one started in General and woken for the Room's request too.
      it.each(["the Room", "General"])(
        "counts as given to a run started in %s only what its watch hands over",
        async (where) => {
          await homeListing({});
          const { message, general } = await ownerAsks("@agent restock the mugs");
          const given = where === "General" ? [general, message] : [message];
          for (const trigger of given)
            await dispatchStore.recordTrigger({
              workspaceId: WORKSPACE_ID,
              triggerMessageId: trigger.id,
              threadId: trigger.threadId,
              agentId: "default",
            });
          const claim = await dispatchStore.claimNextPending(WORKSPACE_ID, { agentId: "default" });
          holdRun(claim!.run.runId);
          const cover = dispatchStore.coverDeliveredRequests.bind(dispatchStore);
          const covered: string[] = [];
          vi.spyOn(dispatchStore, "coverDeliveredRequests").mockImplementation(async (input) => {
            covered.push(...input.messageIds);
            return cover(input);
          });
          const watch = await invoke("watch", { cwd: workspaceRoot, actor: "agent", timeoutMs: 0 });
          expect(covered.sort()).toEqual(given.map((row) => row.id).sort());
          expect(ids(watch.messages).sort()).toEqual(
            given.map((row) => cliMessageId(row.id)).sort(),
          );
        },
      );

      it("doesn't hand a run a Room's request when sharing starts as it is counted", async () => {
        const home = await homeListing({});
        const { message } = await ownerAsks("@agent restock the mugs");
        await dispatchStore.recordTrigger({
          workspaceId: WORKSPACE_ID,
          triggerMessageId: message.id,
          threadId: message.threadId,
          agentId: "default",
        });
        const claim = await dispatchStore.claimNextPending(WORKSPACE_ID, { agentId: "default" });
        holdRun(claim!.run.runId);
        const cover = dispatchStore.coverDeliveredRequests.bind(dispatchStore);
        const covered: string[] = [];
        vi.spyOn(dispatchStore, "coverDeliveredRequests").mockImplementation(async (input) => {
          covered.push(...input.messageIds);
          await home.relist({ grants: [share()] });
          return cover(input);
        });
        const watch = await invoke("watch", { cwd: workspaceRoot, actor: "agent", timeoutMs: 0 });
        expect(covered).toContain(message.id);
        expect(ids(watch.messages)).not.toContain(cliMessageId(message.id));
      });

      it("hands a waiting watch a Room's request a listing after a pull, not a paced minute later", async () => {
        const home = await homeListing({});
        const { thread } = await ownerAsks();
        const first = await invoke("watch", { ...terminal(), timeoutMs: 0 });
        serverOptions.relistRoom = (workspaceId) => home.rosters.checkRoom(workspaceId);
        serverOptions.waitRoom = (workspaceId) => home.rosters.waitRoom(workspaceId);
        home.pulledFrom({});
        // The watch starts after the request is written, so it holds it from its first read.
        const asked = await ask(thread.id, "@terminal and the cups");
        const watching = await invoke("watch", {
          ...terminal(),
          timeoutMs: 8_000,
          cursor: first.cursor,
        });
        expect(ids(watching.messages)).toEqual([cliMessageId(asked.id)]);
      });

      it("takes an agent's reply after a pull once its write lists the home's shares again", async () => {
        const home = await homeListing({});
        const { thread } = await ownerAsks();
        home.pulledFrom({});
        await expect(
          sendReply({ ...terminal(), thread: thread.id, body: "On it" }),
        ).resolves.toMatchObject({ messageId: expect.any(String) });
      });

      it("keeps a Room's own run out of another canvas's shared Room, reading or writing", async () => {
        const { message, shared, there, run } = await fairRunBesideSharedStall();
        const watch = await invoke("watch", { ...run, timeoutMs: 0 });
        expect(ids(watch.messages)).toContain(cliMessageId(message.id));
        expect(ids(watch.messages)).not.toContain(cliMessageId(there.id));
        await expect(
          sendReply({ ...run, thread: shared.id, body: "from the Fair's run" }),
        ).rejects.toThrow("doesn't take part in shared Rooms.");
        expect(await roomBodies(shared.id)).toEqual(["@agent the stall's float"]);
      });

      it("reads sharing after it finds where each request is", async () => {
        const home = await homeListing({});
        const { message, general } = await ownerAsks();
        const listChannels = context.store.listChannels.bind(context.store);
        vi.spyOn(context.store, "listChannels").mockImplementationOnce(async (input) => {
          await home.relist({ grants: [share()] });
          return await listChannels(input);
        });
        const watch = await watched();
        expect(watch).toContain(cliMessageId(general.id));
        expect(watch).not.toContain(cliMessageId(message.id));
      });

      it("leaves out notices that open a message in a shared Room", async () => {
        await homeListing({ grants: [share()] });
        const { thread, general } = await ownerAsks();
        const visitor = await ask(thread.id, "@Sam supplier margins", "friend");
        const notice = (id: string, threadId: string, messageId: string) => ({
          id,
          kind: "chat",
          title: "Friend mentioned you",
          body: id,
          sender: { kind: "person", label: "Friend" },
          createdAtMs: 1,
          read: false,
          opens: { to: "chat", thread: threadId, message: messageId },
        });
        serverOptions.notices = async () =>
          [
            notice("in the Room", thread.id, visitor.id),
            notice("in General", general.threadId, general.id),
          ] as never;
        const notices = JSON.stringify(await invokeAny("notices", terminal() as never));
        expect(notices).not.toContain("in the Room");
        expect(notices).toContain("in General");
        // A person's own CLI still lists both.
        callerRunSecret = undefined;
        const own = JSON.stringify(
          await invokeAny("notices", { cwd: workspaceRoot, actor: "human" } as never),
        );
        expect(own).toContain("in the Room");
      });

      describe("deleting", () => {
        let deleted: string[];
        // What happens while the relay is made ready, before the delete goes.
        let preparing: (() => Promise<void>) | undefined;
        beforeEach(() => {
          deleted = [];
          preparing = undefined;
          context = {
            ...context,
            deleteMessage: async (
              input: { messageId: string },
              options?: { beforeSend?(): void },
            ) => {
              await preparing?.();
              options?.beforeSend?.();
              deleted.push(input.messageId);
              return { deleted: true as const };
            },
          };
        });
        const sharedRefusal = "An agent can delete only its own messages in a shared Room.";
        const unnamedRefusal =
          "An agent that gives no name can't delete messages in a shared Room.";

        it("refuses a delete of another's message in a shared Room, named or not", async () => {
          await homeListing({ grants: [share()] });
          const { message } = await ownerAsks();
          await expect(remove(cliMessageId(message.id))).rejects.toThrow(sharedRefusal);
          callerRunSecret = undefined;
          await expect(remove(cliMessageId(message.id), unnamed())).rejects.toThrow(unnamedRefusal);
          await expect(remove("msg-missing", unnamed())).rejects.toThrow(
            "no such thread or message",
          );
          expect(deleted).toEqual([]);
          // A person's own CLI deletes as before.
          await expect(
            remove(cliMessageId(message.id), { cwd: workspaceRoot, actor: "human" }),
          ).resolves.toMatchObject({ deleted: true });
        });

        it("refuses a delete when the canvas is shared while the relay is made ready", async () => {
          const home = await homeListing({});
          const { message } = await ownerAsks();
          preparing = () => home.relist({ grants: [share()] });
          await expect(remove(cliMessageId(message.id))).rejects.toThrow(sharedRefusal);
          expect(deleted).toEqual([]);
        });

        // `message` is the id the CLI shows.
        const remove = (message: string, caller: Record<string, unknown> = terminal()) =>
          invokeAny("chatDelete", { ...caller, message } as never);

        it("deletes an agent's own message in a shared Room, and no one else's", async () => {
          const home = await homeListing({});
          const { thread, message } = await ownerAsks();
          const own = await sendReply({ ...terminal(), thread: thread.id, body: "On it" });
          await home.relist({ grants: [share()] });
          await expect(remove(cliMessageId(message.id))).rejects.toThrow(sharedRefusal);
          callerRunSecret = undefined;
          await expect(remove(own.messageId, unnamed())).rejects.toThrow(unnamedRefusal);
          await expect(remove(own.messageId)).resolves.toMatchObject({ deleted: true });
          expect(deleted).toHaveLength(1);
          expect(deleted).not.toContain(message.id);
        });

        it("refuses an agent's delete of a synced message that names it under another's key", async () => {
          const home = await homeListing({});
          const { thread } = await ownerAsks();
          const own = await sendReply({ ...terminal(), thread: thread.id, body: "On it" });
          await home.relist({ grants: [share()] });
          // Another person's agent of the same id wrote it, on their computer.
          const theirs = deriveChatActorKey({
            credentials: { serverUrl: "https://relay.example", userId: "friend" },
            installationId: "their-computer",
            workspaceId: WORKSPACE_ID,
            writer: { via: "cli", actor: "agent", agentId: "terminal" },
            displayName: "Terminal",
          })!;
          const read = context.store.getMessage.bind(context.store);
          vi.spyOn(context.store, "getMessage").mockImplementation(async (input) => {
            const message = await read(input);
            return message && { ...message, authorActorKey: theirs };
          });
          await expect(remove(own.messageId)).rejects.toThrow(sharedRefusal);
          expect(deleted).toEqual([]);
        });
      });
    });
  });

  it("confines Access to the registered workspace and schema-parses every answer without secret fields", async () => {
    const secret = {
      credentials: "secret",
      bearerUrl: "secret",
      invitationUrl: "secret",
      shareCode: "secret",
    };
    const answer = {
      ...secret,
      ref: { kind: "path", path: "Notes/a.md", versionId: null },
      rows: [],
      visibility: "visible",
      unknownReason: null,
      coverage: { kind: "granted", complete: true, observation: "interval", ...secret },
      checkedAtMs: 1,
      freshness: "stale",
      nextCursor: null,
    };
    const object = vi.fn(async () => answer as never),
      sharing = vi.fn(async () => ({ ...answer, ref: null }) as never);
    context.access = { object, sharing, refresh: vi.fn() };
    context.readOnly = true;
    const response = await sendRequest("accessObject", {
      cwd: workspaceRoot,
      actor: "agent",
      ref: { kind: "path", path: "Notes/a.md" },
    });
    expect(response).toMatchObject({
      ok: true,
      result: { freshness: "stale", coverage: { complete: true } },
    });
    expect(JSON.stringify(response)).not.toContain("secret");
    expect(object).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ref: { kind: "path", path: "Notes/a.md", versionId: null } }),
    );
    for (const args of [
      { cwd: workspaceRoot, actor: "agent", lane: "received", workspaceId: "other" },
      {
        cwd: workspaceRoot,
        actor: "agent",
        ref: { kind: "path", path: "a.md", workspaceId: "other" },
      },
    ])
      expect(await sendRequest("accessSharing", args)).toMatchObject({ ok: false });
    expect(sharing).not.toHaveBeenCalled();
    expect(
      await sendRequest("accessObject", {
        cwd: workspaceRoot,
        actor: "agent",
        ref: { kind: "path", path: "../outside.md" },
      }),
    ).toMatchObject({ ok: false });
    expect(object).toHaveBeenCalledOnce();
  });

  it("moves a received widget through the server, from the bounds its revision names", async () => {
    callerRunSecret = undefined;
    registryWorkspace.readOnly = context.readOnly = true;
    const id = "311cc01e-efad-4dd1-8f21-78ed4ec9492f";
    const folder = `canvas-${id}`;
    const widgetId = "6f1d1f43-9a4e-4d3c-9f8e-3c1a2b0d5e71";
    const bounds = { x: -12.5, y: 0.1, width: 540, height: 560 };
    const to = { ...bounds, x: 300 };
    const reference = "A".repeat(43);
    context.receivedCanvas = async () => ({
      title: "Market",
      folder,
      references: [reference],
      widgets: [{ id: widgetId, bounds, reference, revision: receivedRevision(bounds) }],
    });
    const move = vi.fn(async () => true);
    context.moveReceivedWidgets = move;
    context.writeFiles = vi.fn();
    const request = { cwd: workspaceRoot, actor: "agent" as const, widgetId, bounds: to };
    const revision = receivedRevision(bounds);
    const moved = await invokeAny("canvasUpdate", { ...request, revision });
    expect(moved).toEqual({
      title: "Market",
      widgetId,
      bounds: to,
      revision: receivedRevision(to),
    });
    expect(move).toHaveBeenCalledExactlyOnceWith({
      canvasId: id,
      moves: [{ id: widgetId, from: bounds, to }],
    });
    // The local copy can lag, so the next move starts from the answer.
    await invokeAny("canvasUpdate", { ...request, revision: receivedRevision(to), bounds });
    expect(move).toHaveBeenLastCalledWith({
      canvasId: id,
      moves: [{ id: widgetId, from: to, to: bounds }],
    });
    move.mockClear();
    for (const refused of [
      { ...request, revision, widgetId: "00000000-0000-4000-8000-000000000000" },
      { ...request, revision: "f".repeat(64) },
    ])
      await expect(invokeAny("canvasUpdate", refused)).rejects.toThrow(
        /wasn't found or has changed/,
      );
    await expect(
      invokeAny("canvasUpdate", { ...request, revision, view: { kind: "table" } }),
    ).rejects.toThrow(/only a widget's bounds/);
    expect(move).not.toHaveBeenCalled();
    move.mockResolvedValueOnce(false);
    await expect(invokeAny("canvasUpdate", { ...request, revision })).rejects.toThrow(
      /wasn't found or has changed/,
    );
    registryWorkspace.joined = context.joined = true;
    move.mockClear();
    await expect(invokeAny("canvasUpdate", { ...request, revision })).rejects.toThrow(
      /in a folder others share with you/,
    );
    expect(move).not.toHaveBeenCalled();
    expect(context.writeFiles).not.toHaveBeenCalled();
  });

  it("keeps a received save off the owner file writer and refuses create, batch and unpinned requests", async () => {
    callerRunSecret = undefined;
    registryWorkspace.readOnly = context.readOnly = true;
    registryWorkspace.canvasShareId = context.canvasShareId = "received";
    const save = vi.fn(async () => ({
      ok: true as const,
      written: ["stock.txt"],
      recipientCopy: "Send changes",
    }));
    const owner = vi.fn();
    context.saveReceivedFile = save;
    context.writeFiles = owner;
    const file = { path: "stock.txt", contentBase64: "eA==", expectedSha256: "a".repeat(64) };
    const write = (files: ArgsFor<"fileWrite">["files"]) =>
      invokeAny("fileWrite", { cwd: workspaceRoot, actor: "agent", files, requestId: "shared" });
    for (const request of [
      [file, file],
      [{ ...file, createOnly: true }],
      [{ ...file, expectedSha256: undefined }],
    ])
      await expect(write(request)).resolves.toMatchObject({ ok: false });
    expect(save).not.toHaveBeenCalled();
    await expect(write([file])).resolves.toMatchObject({ ok: true, recipientCopy: "Send changes" });
    expect(save).toHaveBeenCalledWith(file);
    expect(owner).not.toHaveBeenCalled();
  });

  it("checks the live canvas, page and Edit level before serving a document request again", async () => {
    callerRunSecret = undefined;
    registryWorkspace.readOnly = context.readOnly = true;
    registryWorkspace.canvasShareId = context.canvasShareId = "received";
    const path = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f/Plan.md";
    const reader = { cwd: workspaceRoot, actor: "agent" as const };
    const page = { ...reader, path };
    const change = { ...page, replacement: "Lamps", requestId: "change" };
    const edit = vi.fn(async () => ({ path, changed: true }));
    context.documents = {
      read: async () => ({ path, markdown: "Plan" }),
      edit,
      create: async () => ({ path }),
    };
    for (const access of ["view", "comment", "edit"]) {
      context.receivedFiles = async () => ({ paths: [path], access });
      await expect(invokeAny("fileList", { ...reader, shareId: "other" })).rejects.toThrow(
        /Reopen/,
      );
      await expect(invokeAny("fileList", { ...reader, shareId: "received" })).resolves.toEqual({
        paths: [path],
      });
      await expect(invokeAny("documentRead", page)).resolves.toMatchObject({ markdown: "Plan" });
      await expect(invokeAny("documentRead", { ...page, path: "other.md" })).rejects.toThrow(
        /access/,
      );
      await expect(invokeAny("documentEdit", { ...change, path: "other.md" })).rejects.toThrow(
        /access/,
      );
      if (access === "edit")
        await expect(invokeAny("documentEdit", change)).resolves.toMatchObject({ changed: true });
      else await expect(invokeAny("documentEdit", change)).rejects.toThrow(/Edit/);
    }
    callerRunSecret = RUN_SECRET;
    await expect(invokeAny("documentEdit", change)).rejects.toThrow(/agent you run/);
    callerRunSecret = undefined;
    context.receivedFiles = async () => {
      throw new Error("Access ended.");
    };
    await expect(invokeAny("documentRead", page)).rejects.toThrow(/ended/);
    await expect(invokeAny("documentEdit", change)).rejects.toThrow(/ended/);
    expect(edit).toHaveBeenCalledOnce();
  });

  describe("setting up widgets", () => {
    const id = "311cc01e-efad-4dd1-8f21-78ed4ec9492f";
    const folder = "canvas-" + id;
    const path = folder + "/canvas.dohc.json";
    const stock = "L".repeat(43);
    const page = "P".repeat(43);
    const app = "A".repeat(43);
    const datasetId = "0a1b2c3d-0000-4000-8000-000000000001";
    const tableId = "0a1b2c3d-0000-4000-8000-000000000002";
    const [name, due, tags, secret, hidden] = [..."34567"].map(
      (n) => `0a1b2c3d-0000-4000-8000-00000000000${n}`,
    ) as [string, string, string, string, string];
    const bounds = (x: number) => ({ x, y: 0, width: 400, height: 300 });
    const cardId = (n: number) => `6f1d1f43-9a4e-4d3c-9f8e-00000000000${n}`;
    const list = {
      id: cardId(1),
      reference: stock,
      z: 1,
      bounds: bounds(0),
      view: { kind: "table", search: "lamp" },
    };
    const note = { id: cardId(2), reference: page, z: 2, bounds: bounds(500) };
    const running = { id: cardId(3), reference: app, z: 3, bounds: bounds(1000) };
    const room = { id: cardId(4), reference: "room", z: 4, bounds: bounds(1500) };
    const browser = {
      id: cardId(5),
      reference: "browser",
      z: 5,
      bounds: bounds(2000),
      browser: { url: "https://example.com/private" },
    };
    const newer = { id: cardId(6), reference: "from-a-newer-dohc", z: 6, bounds: bounds(2500) };
    const layout = {
      version: 1,
      id,
      roomId: "room-1",
      title: "Shop",
      channelName: "Shop",
      cards: [list, note, running, room, browser, newer],
    };
    let target: string;
    let writes: number;
    // What a person saves between this agent's read and its write.
    let between: (() => Promise<void>) | undefined;
    const owner = () => ({ cwd: workspaceRoot, actor: "agent" as const, canvas: folder });
    const saved = async () => JSON.parse(await readFile(target, "utf8")) as typeof layout;
    const revisionOf = async (widgetId: string) =>
      (await invokeAny("canvasRead", owner())).widgets.find((w) => w.id === widgetId)!.revision!;

    beforeEach(async () => {
      callerRunSecret = undefined;
      writes = 0;
      between = undefined;
      target = join(workspaceRoot, path);
      await mkdir(join(workspaceRoot, folder));
      await writeFile(target, JSON.stringify(layout));
      context.canvasLink = async (reference) =>
        reference === page
          ? { reference, kind: "file", label: "Plan", open: { to: "file", path: "Plan.md" } }
          : reference === app
            ? { reference, kind: "app", label: "Form", open: { to: "app", path: "Form" } }
            : {
                reference,
                kind: "collection",
                label: "Stock",
                open: { to: "data", datasetId, tableId, datasetPath: "Stock/dataset.json" },
              };
      const field = (fieldId: string, type: string, more = {}) => ({
        fieldId,
        name: type,
        type,
        required: false,
        unique: false,
        ...more,
      });
      context.dataset = async () =>
        ({
          kind: "description",
          dataset: {
            datasetId,
            tables: [
              {
                tableId,
                name: "Stock",
                fields: [
                  field(name, "text"),
                  field(due, "date"),
                  field(tags, "multi-select", { options: ["new"] }),
                  field(secret, "text"),
                  // Its related list is not shared with this person.
                  field(hidden, "relation"),
                ],
              },
            ],
            operations: [
              {
                tableId,
                kind: "read",
                readOnly: true,
                fieldIds: [name, due, tags, hidden],
              },
            ],
          },
        }) as unknown as DatasetResult;
      context.writeFiles = async ([file], _origin, _requestId, guard) => {
        writes += 1;
        const edit = between;
        between = undefined;
        await edit?.();
        guard?.check(file!.path);
        const currentSha256 = createHash("sha256")
          .update(await readFile(target))
          .digest("hex");
        if (file!.expectedSha256 !== currentSha256)
          return { ok: false, reason: "changed", currentSha256, written: [] };
        await writeFile(target, Buffer.from(file!.contentBase64, "base64"));
        return { ok: true, written: [path] };
      };
    });

    it("only locates current, visible pages and pictures on disk in the open version", async () => {
      const adapter = sourceCaptureAdapter(new Map());
      const version = {
        id: "main",
        kind: "main" as const,
        name: "Main",
        workspaceId: WORKSPACE_ID,
        createdAtMs: 1,
      };
      const active = vi.spyOn(adapter, "getActiveVersion").mockResolvedValue(version);
      const paths = [
        "Poster.md",
        "Proof.png",
        "Hidden.md",
        "Absent.md",
        "Private.md",
        "Draft.md",
        "Deleted.md",
        "Alias/Poster.md",
        "List.csv",
        "shared-with-me/Other.md",
      ];
      await mkdir(join(workspaceRoot, ".dohc"), { recursive: true });
      await mkdir(join(workspaceRoot, "shared-with-me"), { recursive: true });
      for (const path of paths)
        if (path !== "Absent.md" && !path.startsWith("Alias/"))
          await writeFile(join(workspaceRoot, path), "");
      await symlink(
        workspaceRoot,
        join(workspaceRoot, "Alias"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await writeFile(
        join(workspaceRoot, ".dohc", "visibility.toml"),
        '[[rule]]\npath = "Hidden.md"\nvisibility = "hidden"\n',
      );
      await writeFile(
        join(workspaceRoot, ".dohc", "files.toml"),
        '[[rule]]\npath = "Private.md"\ntracked = false\n',
      );
      const refs = paths.map((_, i) => String.fromCharCode(65 + i).repeat(43));
      vi.spyOn(adapter, "resolveWorkReference").mockImplementation(async ({ reference }) => {
        const path = paths[refs.indexOf(reference)]!;
        return {
          status: "found",
          reference,
          target: {
            kind: "file",
            versionId: path === "Draft.md" ? "draft" : "main",
            objectId: reference,
          },
          path,
          state: path === "Deleted.md" ? "deleted" : "live",
          createdAtMs: 1,
          registration: "registered",
        };
      });
      const read = () =>
        canvasFilePaths(
          adapter,
          { workspaceId: WORKSPACE_ID, rootPath: workspaceRoot },
          refs,
          new AbortController().signal,
        );
      expect(await read()).toEqual(
        new Map([
          [refs[0], paths[0]],
          [refs[1], paths[1]],
        ]),
      );
      active.mockResolvedValueOnce(version).mockResolvedValueOnce({ ...version, id: "draft" });
      expect(await read()).toEqual(new Map());
      await writeFile(join(workspaceRoot, ".dohc", "files.toml"), "broken");
      expect(await read()).toEqual(new Map());
    });

    it("matches a visible source and browser anchor without returning private browser data", async () => {
      const filePath = "Posters/Artwork.md";
      const files = vi.fn(async () => new Map([[page, filePath]]));
      context.canvasFiles = files;
      const read = () => requestDeclaredTool(toolContext(), "dohc_read_canvas", { canvas: folder });
      const result = await read();
      expect(result).toMatchObject({
        widgets: [{ id: list.id }, { id: note.id, filePath }, { id: running.id }],
        occupied: [
          { kind: "room", bounds: room.bounds },
          { kind: "browser", id: browser.id, bounds: browser.bounds },
        ],
      });
      expect(JSON.stringify(result)).not.toContain("example.com");
      expect(files).toHaveBeenCalledWith([stock, page, app]);
      anyRoomOrAutomationRun = true;
      expect(JSON.stringify(await read())).not.toContain(filePath);
      expect(files).toHaveBeenCalledTimes(1);
      anyRoomOrAutomationRun = false;
      files.mockImplementationOnce(async () => {
        anyRoomOrAutomationRun = true;
        return new Map([[page, filePath]]);
      });
      expect(JSON.stringify(await invokeAny("canvasRead", owner()))).not.toContain(filePath);
      expect(await saved()).toEqual(layout);
    });

    it("places an existing private Room comparison once and refuses mixed-up links", async () => {
      chatRow = {};
      const { thread, wireId } = await startCanvasRoom(folder, "Frames", "Which opener?");
      await writeFile(target, JSON.stringify({ ...layout, roomId: wireId }));
      const images = [
        { option: "Daylight", path: "z.png" },
        { option: "Night", path: "a.png" },
      ];
      const attachments = images.map(({ path }, i) => ({
        objectId: "object_" + i,
        pathHint: path,
      }));
      context.fileObjectIdForPath = async (path) =>
        attachments.find((a) => a.pathHint === path)?.objectId ?? null;
      const message = await context.store.sendMessage({
        workspaceId: WORKSPACE_ID,
        threadId: thread.id,
        authorActorKey: null,
        author: { kind: "agent", displayName: "Studio" },
        body: "Which frame?",
        needsDecision: true,
        options: images.map((i) => i.option),
        attachments,
      });
      const decision = {
        threadId: cliThreadId(thread.id),
        messageId: cliMessageId(message.id),
        images,
      };
      const place = () => invokeAny("canvasPlace", { ...owner(), decision });
      const personal = await context.store.sendMessage({
        workspaceId: WORKSPACE_ID,
        threadId: thread.id,
        authorActorKey: null,
        author: { kind: "human", displayName: "Sam" },
        body: "Which frame?",
        needsDecision: true,
        options: images.map((i) => i.option),
        attachments,
      });
      await expect(
        invokeAny("canvasPlace", {
          ...owner(),
          decision: { ...decision, messageId: cliMessageId(personal.id) },
        }),
      ).rejects.toThrow(/agent/);
      await expect(
        invokeAny("canvasPlace", {
          ...owner(),
          decision: { ...decision, images: [images[0], images[0]] },
        }),
      ).rejects.toThrow(/both choices/);
      const other = await startCanvasRoom("canvas-" + cardId(8), "Other", "Another question");
      await expect(
        invokeAny("canvasPlace", {
          ...owner(),
          decision: { ...decision, threadId: other.thread.id },
        }),
      ).rejects.toThrow(/this canvas/);
      const home = serverOptions.roomHome;
      serverOptions.roomHome = () => null;
      await expect(place()).rejects.toThrow(/private Room/);
      serverOptions.roomHome = home;
      expect(writes).toBe(0);
      const first = await place();
      expect(first).toMatchObject({ status: "placed" });
      expect(first).not.toHaveProperty("link");
      await expect(placeWidget(toolContext(), { decision })).resolves.toEqual({
        ...first,
        status: "already-present",
      });
      expect(writes).toBe(1);
      expect((await saved()).cards.at(-1)).toMatchObject({
        reference: "decision",
        decision: {
          threadId: thread.id,
          messageId: message.id,
          images: images.map((i) => ({
            option: i.option,
            attachmentId: message.attachments.find((a) => a.pathHint === i.path)!.attachmentId,
          })),
        },
      });
      expect((await invokeAny("canvasRead", owner())).occupied).toContainEqual({
        kind: "decision",
        bounds: first.bounds,
      });
    });

    describe("a design decision beside its screenshot", () => {
      const reference = "R".repeat(43);
      const datasetPath = "Decisions/dataset.json";
      const operationId = cardId(7);
      const key = cardId(8);
      const revisionSha256 = "a".repeat(64);
      const screenshot = { ...note, reference: "S".repeat(43) };
      const design = { ...layout, title: "Navigation", cards: [screenshot] };
      let recordId: string | number;
      let rows: { id: string | number; version: number; values: Record<string, string> }[];
      let reads: number;
      let readable: string[];
      beforeEach(async () => {
        await writeFile(target, JSON.stringify(design));
        readable = [key, name];
        reads = 0;
        recordId = 0;
        rows = [{ id: 0, version: 3, values: { [name]: "Keep the map visible on mobile" } }];
        context.makeWorkReference = async (input) => {
          expect(input).toEqual({ kind: "transactionalRecord", datasetId, tableId, recordId });
          return reference;
        };
        context.canvasLink = async (ref) =>
          ref === reference
            ? {
                reference: ref,
                kind: "data",
                label: "Decisions",
                open: { to: "data", datasetId, datasetPath, tableId, recordId },
              }
            : undefined;
        context.dataset = async (request, agent) => {
          expect(request).toMatchObject({ workspaceId: WORKSPACE_ID, datasetPath });
          if (request.action === "describe")
            return {
              kind: "description",
              dataset: {
                datasetId,
                datasetPath,
                name: "Decisions",
                revision: 4,
                revisionSha256,
                tables: [
                  {
                    tableId,
                    name: "Design",
                    primaryKeyFieldId: key,
                    fields: [
                      {
                        fieldId: key,
                        name: "ID",
                        type: typeof recordId === "string" ? "text" : "number",
                        required: true,
                        unique: true,
                      },
                      {
                        fieldId: name,
                        name: "Decision",
                        type: "text",
                        required: true,
                        unique: false,
                      },
                    ],
                  },
                ],
                operations: [
                  {
                    tableId,
                    operationId,
                    name: "readDecisions",
                    label: "Read decisions",
                    access: "owner",
                    kind: "read",
                    readOnly: true,
                    fieldIds: readable,
                  },
                  {
                    tableId,
                    operationId: cardId(9),
                    name: "readForExport",
                    label: "Export decisions",
                    access: "owner",
                    kind: "read",
                    readOnly: true,
                    fieldIds: [key, name],
                  },
                ],
              },
            };
          expect(agent).toMatchObject({ depth: 0 });
          expect(request).toMatchObject({
            action: "invoke",
            operationId,
            expectedDatasetId: datasetId,
            revision: 4,
            revisionSha256,
            input: { limit: 1, filters: [{ fieldId: key, value: recordId }] },
          });
          reads++;
          return {
            kind: "invoked",
            result: { rows, nextCursor: null },
            revision: 4,
            replayed: false,
          };
        };
      });

      it("places one opaque reference, moves it by revision and puts it back without a view", async () => {
        const mcp = toolContext();
        await expect(
          mcpMakeLink(mcp, { path: "Decisions", tableId, recordId }),
        ).resolves.toMatchObject({ reference, kind: "record" });
        const at = bounds(screenshot.bounds.x + screenshot.bounds.width + 24);
        const placed = await invokeAny("canvasPlace", { ...owner(), reference, bounds: at });
        const { widgetId, revision } = placed;
        expect(placed).toMatchObject({ status: "placed", link: `@[work:${reference}]` });
        expect(await placeWidget(mcp, { reference })).toEqual({
          ...placed,
          status: "already-present",
        });
        expect((await saved()).cards).toEqual([
          screenshot,
          { id: widgetId, reference, bounds: at, z: screenshot.z + 1 },
        ]);
        const canvas = await requestDeclaredTool(mcp, "dohc_read_canvas", {});
        expect(canvas).toMatchObject({
          widgets: expect.arrayContaining([{ id: widgetId, reference, bounds: at, revision }]),
        });
        const widget = { ...owner(), widgetId, revision };
        const view = { kind: "table" as const };
        await expect(invokeAny("canvasPlace", { ...owner(), reference, view })).rejects.toThrow(
          /Only a list/,
        );
        await expect(invokeAny("canvasUpdate", { ...widget, view })).rejects.toThrow(/Only a list/);
        const moved = await invokeAny("canvasUpdate", { ...widget, bounds: bounds(-500) });
        expect(moved).not.toHaveProperty("view");
        await expect(invokeAny("canvasRemove", widget)).rejects.toThrow(/Read the canvas again/);
        const removed = await invokeAny("canvasRemove", { ...widget, revision: moved.revision });
        expect(removed).toEqual({ title: design.title, widgetId, reference, bounds: moved.bounds });
        expect(await saved()).toEqual(design);
        expect(reads).toBe(2);
        await expect(
          placeWidget(mcp, { reference: removed.reference, bounds: removed.bounds }),
        ).resolves.toMatchObject({ status: "placed" });
      });

      it("never uses an alternate read when the displayed list lacks the key or comes from a share", async () => {
        readable = [name];
        const place = () => invokeAny("canvasPlace", { ...owner(), reference });
        await expect(place()).rejects.toThrow(/primary key/);
        readable = [key, name];
        registryWorkspace.readOnly = context.readOnly = true;
        await expect(place()).rejects.toThrow();
        expect(reads).toBe(0);
        expect(writes).toBe(0);
      });

      it("never falls back to the list or a differently typed ID when a record is gone", async () => {
        const place = () => invokeAny("canvasPlace", { ...owner(), reference });
        rows = [];
        await expect(place()).rejects.toThrow(/record is unavailable/);
        recordId = "1";
        rows = [{ id: 1, version: 1, values: {} }];
        await expect(place()).rejects.toThrow(/record is unavailable/);
        expect(writes).toBe(0);
        rows[0]!.id = "1";
        await expect(place()).resolves.toMatchObject({ status: "placed" });
      });
    });

    it("changes only what it is given and answers with the next revision", async () => {
      const revision = await revisionOf(list.id);
      const moved = await invokeAny("canvasUpdate", {
        ...owner(),
        widgetId: list.id,
        revision,
        bounds: bounds(-900),
      });
      expect(moved).toMatchObject({ view: list.view, bounds: bounds(-900) });
      const view = { kind: "calendar" as const, field: due };
      const shown = await invokeAny("canvasUpdate", {
        ...owner(),
        widgetId: list.id,
        revision: moved.revision,
        view,
      });
      expect(shown).toMatchObject({ view, bounds: bounds(-900) });
      expect(shown.revision).toBe(await revisionOf(list.id));
      expect((await saved()).cards).toEqual([
        { ...list, view, bounds: bounds(-900) },
        ...layout.cards.slice(1),
      ]);
    });

    it("never writes over a person's edit of the same widget made between read and write", async () => {
      for (const change of [
        { ...list, bounds: bounds(-900) },
        { ...list, view: { kind: "table", search: "chair" } },
        undefined,
      ]) {
        for (const verb of ["canvasUpdate", "canvasRemove"] as const) {
          await writeFile(target, JSON.stringify(layout));
          const widget = { ...owner(), widgetId: list.id, revision: await revisionOf(list.id) };
          const edited = { ...layout, cards: [...(change ? [change] : []), note] };
          between = () => writeFile(target, JSON.stringify(edited));
          await expect(
            verb === "canvasUpdate"
              ? invokeAny(verb, { ...widget, bounds: bounds(9000) })
              : invokeAny(verb, widget),
          ).rejects.toThrow(/Read the canvas again/);
          expect(await saved()).toEqual(edited);
        }
      }
    });

    it("keeps a person's edit of another widget made between read and write", async () => {
      const revision = await revisionOf(list.id);
      const movedNote = { ...note, bounds: bounds(-900) };
      between = () => writeFile(target, JSON.stringify({ ...layout, cards: [list, movedNote] }));
      await invokeAny("canvasRemove", { ...owner(), widgetId: list.id, revision });
      expect(writes).toBe(2);
      expect((await saved()).cards).toEqual([movedNote]);
    });

    it("refuses to change a canvas whose layout file isn't UTF-8", async () => {
      const bytes = Buffer.from(JSON.stringify({ ...layout, title: "José" }), "latin1");
      await writeFile(target, bytes);
      const widget = { ...owner(), widgetId: list.id, revision: await revisionOf(list.id) };
      await expect(invokeAny("canvasRemove", widget)).rejects.toThrow("UTF-8");
      expect(writes).toBe(0);
      expect(await readFile(target)).toEqual(bytes);
    });

    it("refuses a view the window would not offer, on update and place", async () => {
      const revision = await revisionOf(list.id);
      for (const view of [
        { kind: "calendar" as const, field: name },
        { kind: "board" as const, field: secret },
        { kind: "table" as const, sort: { fieldId: secret, direction: "asc" as const } },
        // The list's own read refuses this, so saving it would leave the list unable to load.
        { kind: "table" as const, filters: [{ fieldId: tags, value: ["new", "new"] }] },
        { kind: "table" as const, filters: [{ fieldId: hidden, value: "7" }] },
      ]) {
        await expect(
          invokeAny("canvasUpdate", { ...owner(), widgetId: list.id, revision, view }),
          JSON.stringify(view),
        ).rejects.toThrow(/Choose|can't show|doesn't use field|needs a date field/);
        await expect(
          invokeAny("canvasPlace", { ...owner(), reference: stock, view }),
          JSON.stringify(view),
        ).rejects.toThrow(/Choose|can't show|doesn't use field|needs a date field/);
      }
      const view = { kind: "table" as const };
      await expect(
        invokeAny("canvasUpdate", {
          ...owner(),
          widgetId: note.id,
          revision: await revisionOf(note.id),
          view,
        }),
      ).rejects.toThrow(/Only a list widget has a view/);
      await expect(invokeAny("canvasPlace", { ...owner(), reference: page, view })).rejects.toThrow(
        /Only a list widget has a view/,
      );
      expect(writes).toBe(0);
    });

    it("filters the existing stock table by date only on a revision-checked update", async () => {
      const view = {
        kind: "table" as const,
        filters: [{ fieldId: due, value: "2026-05-16" }],
      };
      const placed = await invokeAny("canvasPlace", { ...owner(), reference: stock, view });
      expect(placed).toMatchObject({ status: "already-present", widgetId: list.id });
      expect(writes).toBe(0);

      await invokeAny("canvasUpdate", {
        ...owner(),
        widgetId: placed.widgetId,
        revision: placed.revision,
        view,
      });
      expect((await saved()).cards).toEqual([{ ...list, view }, ...layout.cards.slice(1)]);
    });

    it("places a second view of one list where asked, once", async () => {
      const place = { ...owner(), reference: stock };
      await expect(invokeAny("canvasPlace", place)).resolves.toMatchObject({
        status: "already-present",
        widgetId: list.id,
        bounds: list.bounds,
        revision: await revisionOf(list.id),
      });
      const board = { ...place, view: { kind: "board" as const, field: name } };
      const placed = await invokeAny("canvasPlace", { ...board, bounds: bounds(-900) });
      expect(placed).toMatchObject({ status: "placed", bounds: bounds(-900) });
      expect(placed.revision).toBe(await revisionOf(placed.widgetId));
      await expect(invokeAny("canvasPlace", { ...board, bounds: bounds(9000) })).resolves.toEqual({
        ...placed,
        status: "already-present",
      });
      expect((await saved()).cards.at(-1)).toEqual({
        id: placed.widgetId,
        reference: stock,
        z: 7,
        bounds: bounds(-900),
        view: board.view,
      });
    });

    it("removes a widget and answers with what puts it back", async () => {
      const removed = await invokeAny("canvasRemove", {
        ...owner(),
        widgetId: list.id,
        revision: await revisionOf(list.id),
      });
      expect(removed).toEqual({
        title: "Shop",
        widgetId: list.id,
        reference: stock,
        view: list.view,
        bounds: list.bounds,
      });
      expect((await saved()).cards).toEqual(layout.cards.slice(1));
      const { reference, view, bounds: at } = removed;
      await invokeAny("canvasPlace", { ...owner(), reference, view, bounds: at });
      expect((await saved()).cards.at(-1)).toMatchObject({ reference, view, bounds: at });
    });

    it("refuses to grow a layout past what the window opens, and says both sizes", async () => {
      const large = { ...newer, note: "" };
      const grown = { ...layout, cards: [...layout.cards.slice(0, -1), large] };
      large.note = "x".repeat(
        WORKSPACE_TEXT_EDITOR_MAX_BYTES - Buffer.byteLength(JSON.stringify(grown, null, 2)) - 1,
      );
      await writeFile(target, JSON.stringify(grown));
      const before = await readFile(target, "utf8");
      await expect(
        invokeAny("canvasPlace", {
          ...owner(),
          reference: stock,
          view: { kind: "board", field: name },
        }),
      ).rejects.toThrow(new RegExp(`limit ${WORKSPACE_TEXT_EDITOR_MAX_BYTES} bytes, observed`));
      expect(writes).toBe(0);
      expect(await readFile(target, "utf8")).toBe(before);
    });

    it("removes an app only while it is known to be closed", async () => {
      const remove = async () =>
        invokeAny("canvasRemove", {
          ...owner(),
          widgetId: running.id,
          revision: await revisionOf(running.id),
        });
      await expect(remove()).rejects.toThrow(/may still be open/);
      serverOptions.appOpen = () => true;
      await expect(remove()).rejects.toThrow(/may still be open/);
      expect(writes).toBe(0);
      // It opens after the first check.
      let open = false;
      serverOptions.appOpen = (workspaceId, widgetId) => {
        expect([workspaceId, widgetId]).toEqual([WORKSPACE_ID, running.id]);
        return open;
      };
      between = async () => {
        open = true;
      };
      await expect(remove()).rejects.toThrow(/may still be open/);
      expect(await saved()).toEqual(layout);
      open = false;
      await expect(remove()).resolves.toMatchObject({ reference: app });
      expect((await saved()).cards).toEqual(layout.cards.filter((card) => card !== running));
    });
  });

  it("uses the authenticated Room for both canvas doors and preserves a concurrent layout edit", async () => {
    const workspaceId = WORKSPACE_ID;
    const id = "311cc01e-efad-4dd1-8f21-78ed4ec9492f";
    const folder = "canvas-" + id;
    const path = folder + "/canvas.dohc.json";
    const target = join(workspaceRoot, path);
    const { channel, thread, wireId } = await startCanvasRoom(folder, "Requests", "Build a form");
    // A browser card is neither read as a work reference nor dropped on placement.
    const browser = {
      id: "6f1d1f43-9a4e-4d3c-9f8e-3c1a2b0d5e71",
      reference: "browser",
      z: 1,
      bounds: { x: 0, y: 0, width: 540, height: 560 },
      browser: { url: "https://example.com" },
    };
    const layout = {
      version: 1,
      id,
      roomId: wireId,
      title: "Requests",
      channelName: channel.name,
      cards: [browser],
    };
    await mkdir(join(workspaceRoot, folder));
    await writeFile(target, JSON.stringify(layout));
    // The simplest app an agent writes: a folder with only index.html.
    await mkdir(join(workspaceRoot, "Form"));
    await writeFile(join(workspaceRoot, "Form", "index.html"), "<p>Form</p>");
    await writeFile(join(workspaceRoot, "Form", "style.css"), "p { color: red }");
    await mkdir(join(workspaceRoot, "Site"));
    await writeFile(join(workspaceRoot, "Site", "index.html"), "<p>Site</p>");
    await writeFile(join(workspaceRoot, "Site", "package.json"), "{}");
    const reference = "A".repeat(43);
    const site = "S".repeat(43);
    const reader = { cwd: workspaceRoot, actor: "agent" as const };
    const mcp = toolContext();
    context.checkRoom = async (room) => {
      expect(room).toEqual({ wireId, folder });
      return () => {};
    };
    const page = "P".repeat(43);
    const note = "Volunteer brief.md";
    context.canvasLink = async (ref) =>
      ref === page
        ? { reference: page, kind: "file", label: note, open: { to: "file", path: note } }
        : ref === site
          ? { reference: site, kind: "app", label: "Site", open: { to: "app", path: "Site" } }
          : { reference, kind: "app", label: "Form", open: { to: "app", path: "Form" } };
    const written: unknown[] = [];
    context.writeFiles = async (files, origin, _id, guard) => {
      const file = files[0]!;
      expect(guard?.expectedVersionId).toBe("main");
      expect(file.path).toBe(path);
      expect(file.expectedSha256).toBe(
        createHash("sha256")
          .update(await readFile(target))
          .digest("hex"),
      );
      guard?.check(file.path);
      written.push(origin);
      if (written.length === 1) {
        await writeFile(target, JSON.stringify({ ...layout, title: "Renamed" }));
        return { ok: false, reason: "concurrent edit", currentSha256: "a".repeat(64), written: [] };
      }
      await writeFile(target, Buffer.from(file.contentBase64, "base64"));
      return { ok: true, written: [path] };
    };
    // External / owner callers (without a run secret) can list, read, and place on the sole canvas.
    callerRunSecret = undefined;
    await expect(requestDeclaredTool(mcp, "dohc_list_canvases", {})).resolves.toEqual({
      canvases: [{ folder, title: "Requests", widgetCount: 0 }],
    });
    const occupied = [{ kind: "browser", id: browser.id, bounds: browser.bounds }];
    await expect(invokeAny("canvasRead", reader)).resolves.toEqual({
      title: "Requests",
      folder,
      references: [],
      widgets: [],
      occupied,
    });
    // Room run stays bound to its own Room canvas and refuses cross-canvas or chained calls.
    holdRun("run-1");
    const slot = agentRunSlot!;
    slot.run.threadId = thread.id;
    slot.run.room = { wireId, folder };
    callerRunSecret = RUN_SECRET;
    const otherCanvas = "canvas-22222222-2222-4222-8222-222222222222";
    await expect(invokeAny("canvasRead", { ...reader, canvas: otherCanvas })).rejects.toThrow(
      /own canvas/,
    );
    for (const verb of ["canvasUpdate", "canvasRemove"] as const)
      await expect(
        invokeAny(verb, {
          ...reader,
          canvas: otherCanvas,
          widgetId: browser.id,
          revision: "a".repeat(64),
          ...(verb === "canvasUpdate" ? { bounds: browser.bounds } : {}),
        }),
      ).rejects.toThrow(/own canvas/);
    // Room run cannot bypass Room scope by spoofing --agent-id.
    await expect(invokeAny("canvasRead", { ...reader, agentId: "terminal" })).rejects.toThrow(
      /own canvas/,
    );
    await expect(invokeAny("canvasList", { ...reader, agentId: "terminal" })).rejects.toThrow(
      /own canvas/,
    );
    slot.run.depth = 1;
    await expect(invokeAny("canvasRead", reader)).rejects.toThrow(/can't use canvas commands/);
    await expect(invokeAny("canvasList", reader)).rejects.toThrow(/can't use canvas commands/);
    slot.run.depth = 0;
    const deleted = JSON.stringify({ ...layout, deleted: true });
    await writeFile(target, deleted);
    await expect(requestDeclaredTool(mcp, "dohc_read_canvas", {})).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/deleted/i),
    });
    await expect(placeWidget(mcp, { reference })).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/deleted/i),
    });
    expect(await readFile(target, "utf8")).toBe(deleted);
    await writeFile(target, JSON.stringify(layout));
    const drawing = folder + "/Drawing-" + id + ".excalidraw";
    // Only the canvas's own Sketch file counts, and dohc does not open it.
    await mkdir(join(workspaceRoot, drawing));
    await expect(requestDeclaredTool(mcp, "dohc_read_canvas", {})).resolves.toEqual({
      title: "Requests",
      folder,
      references: [],
      widgets: [],
      occupied,
    });
    await rm(join(workspaceRoot, drawing), { recursive: true });
    await expect(
      invokeAny("canvasPlace", { ...reader, reference: "B".repeat(43) }),
    ).rejects.toThrow(/available Markdown page/);
    // A folder that holds a package to build is a site, not an app.
    await expect(placeWidget(mcp, { reference: site })).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("nothing to build"),
    });
    const tool = vi.fn();
    serverOptions.onToolInvoked = tool;
    const placed = await placeWidget(mcp, { reference });
    expect
      .soft(tool)
      .toHaveBeenCalledWith(
        expect.objectContaining({ capabilityId: "canvas.widget.place", outcome: "ok" }),
      );
    expect(placed).toMatchObject({
      title: "Renamed",
      status: "placed",
      link: "@[work:" + reference + "]",
    });
    await expect(invokeAny("canvasPlace", { ...reader, reference })).resolves.toEqual({
      ...placed,
      status: "already-present",
    });
    await writeFile(join(workspaceRoot, drawing), "not JSON");
    const saved = JSON.parse(await readFile(target, "utf8"));
    expect(saved.cards[0]).toEqual(browser);
    const card = saved.cards[1];
    await expect(invokeAny("canvasRead", reader)).resolves.toEqual({
      title: "Renamed",
      folder,
      references: [reference],
      widgets: [
        {
          id: card.id,
          bounds: card.bounds,
          reference,
          revision: expect.stringMatching(/^[a-f\d]{64}$/),
        },
      ],
      occupied,
      drawing,
    });
    expect(placed).toMatchObject({ widgetId: card.id, bounds: card.bounds });
    expect(card.bounds).toMatchObject({ x: 0, y: 584 });
    const room = { ...card, id: "5d0c3e44-1c11-4a56-9d43-1d2f0e8a7b10", reference: "room" };
    await writeFile(target, JSON.stringify({ ...saved, cards: [browser, room, card] }));
    expect(await requestDeclaredTool(mcp, "dohc_read_canvas", {})).toMatchObject({
      widgets: [{ id: card.id, bounds: card.bounds, reference }],
    });
    await writeFile(target, JSON.stringify(saved));
    expect(written).toHaveLength(2);
    expect(written[1]).toMatchObject({
      actorOriginId: "default",
      attribution: { actorKind: "agent", agentRunId: "run-1", depth: 0 },
    });
    expect(writeChanges).toEqual([{ path }]);

    // The first reply can suggest a name, but the same run cannot replace an explicit one.
    serverOptions.chatRuns = {
      dispatchStateForThread: async () => {
        throw Error("Unexpected dispatch lookup");
      },
      retryStoppedRun: async () => false,
      endRunQuietly: () => "not-running",
      selfTestReply: () => null,
      takeCanvasTitle: () => true,
    };
    const automatic = {
      ...layout,
      title: "Canvas",
      channelName: "Canvas " + id.slice(0, 12),
      autoTitle: "available",
    };
    await writeFile(target, JSON.stringify(automatic));
    const suggest = (canvasTitle: string) =>
      replyToChat(mcp, { threadId: thread.id, body: "Planning", canvasTitle });
    for (const title of [
      "Canvas 2",
      "Untitled",
      "One\nTwo",
      "A very long title",
      "計画予定表計画予定表",
      "WWWWWWWWWWWWWW",
    ]) {
      expect(await suggest(title)).toMatchObject({ ok: true });
    }
    expect(written).toHaveLength(2);
    // Another agent posts in the Room only while dohc lists the home's shares as private.
    chatRow.shareRoster = emptyRoster();
    callerRunSecret = undefined;
    expect(await suggest("Wrong Caller")).toMatchObject({ ok: true });
    callerRunSecret = RUN_SECRET;
    expect(await suggest("  Garden   Requests ")).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(target, "utf8"))).toMatchObject({
      title: "Garden Requests",
      autoTitle: "generated",
    });
    expect(writeChanges.at(-1)).toEqual({ path });
    await writeFile(target, JSON.stringify({ ...automatic, deleted: true }));
    expect(await suggest("Deleted")).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(target, "utf8"))).toMatchObject({
      deleted: true,
      title: "Canvas",
    });
    await writeFile(target, JSON.stringify({ ...automatic, autoTitle: undefined }));
    expect(await suggest("New Name")).toMatchObject({ ok: true });
    expect(written).toHaveLength(3);
    // A tracked file may have been deleted before the engine sees the change.
    await expect(placeWidget(mcp, { reference: page })).resolves.toMatchObject({ ok: false });
    await writeFile(join(workspaceRoot, note), "");
    await truncate(join(workspaceRoot, note), 11 * 1024 * 1024);
    await expect(placeWidget(mcp, { reference: page })).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/11\.0 MB.*10 MB/),
    });
    expect(written).toHaveLength(3);
    await writeFile(join(workspaceRoot, note), "Check-in starts at nine.");
    const placedPage = await placeWidget(mcp, { reference: page });
    expect(placedPage).toMatchObject({ status: "placed", link: "@[work:" + page + "]" });
    await expect(invokeAny("canvasPlace", { ...reader, reference: page })).resolves.toEqual({
      ...placedPage,
      status: "already-present",
    });
    expect(written).toHaveLength(4);
    expect(await readFile(join(workspaceRoot, note), "utf8")).toBe("Check-in starts at nine.");
    const files = vi.fn(async () => new Map([[page, note]]));
    context.canvasFiles = files;
    const roomCanvas = await requestDeclaredTool(mcp, "dohc_read_canvas", {});
    expect(roomCanvas).toMatchObject({ title: "Canvas" });
    expect(JSON.stringify(roomCanvas)).not.toContain(note);
    expect(files).not.toHaveBeenCalled();
    const writeAuthoredFile = vi.fn(async (): Promise<never> => {
      throw Error("Unexpected marker write");
    });
    const writeWith =
      (writeAuthoredFile: () => Promise<never>): NonNullable<CliWorkspaceContext["writeFiles"]> =>
      (files, origin, requestId, guard) =>
        writeWorkspaceFilesAs(
          {
            workspace: { rootPath: workspaceRoot, attachmentId: Symbol() },
            state: {},
            signal: new AbortController().signal,
            assertCurrent: vi.fn(),
          },
          files,
          agentWriteAuthor(origin),
          { capture: { writeAuthoredFile }, requestId, ...guard },
        );
    context.writeFiles = writeWith(writeAuthoredFile);
    await symlink(
      join(workspaceRoot, folder),
      join(workspaceRoot, "Shortcut"),
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const spelling of [
      path,
      "./" + path,
      path.replace("/", "\\"),
      path.replace("/", "%2f"),
      "Shortcut/canvas.dohc.json",
    ]) {
      await expect(
        invokeAny("fileWrite", {
          ...reader,
          requestId: "marker-edit",
          files: [{ path: spelling, contentBase64: "e30=" }],
        }),
      ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("canvas place") });
    }
    expect(writeAuthoredFile).not.toHaveBeenCalled();
    const fileOp = { ...reader, requestId: "room-file" };
    context.movePath = context.deletePath = async () => ({
      ok: false,
      reason: "Reached file operation",
    });
    const blocked = { ok: false, reason: expect.stringContaining("canvas place") };
    await expect
      .soft(invokeAny("fileMove", { ...fileOp, fromPath: path, toPath: "moved.json" }))
      .resolves.toMatchObject(blocked);
    await expect
      .soft(
        invokeAny("fileMove", {
          ...fileOp,
          fromPath: "moved.json",
          toPath: "Shortcut/canvas.dohc.json",
          overwrite: true,
        }),
      )
      .resolves.toMatchObject(blocked);
    for (const target of [path, folder]) {
      await expect
        .soft(invokeAny("fileDelete", { ...fileOp, path: target }))
        .resolves.toMatchObject(blocked);
    }
    context.appPublication = async (_input, _agent, build) => {
      if (!build || "room" in build) throw Error("Unexpected approval");
      build.check();
      expect(build.runId).toBe("run-1");
      throw Error("Bound to this Room");
    };
    const approve = {
      action: "approve",
      workspaceId,
      approvalId: id,
      candidateDigest: "a".repeat(64),
    } as const;
    await expect(invokeAny("appPublication", { ...reader, request: approve })).rejects.toThrow(
      /Bound to this Room/,
    );
    callerRunSecret = undefined;
    await expect(invokeAny("appPublication", { ...reader, request: approve })).rejects.toThrow(
      UNPROVEN,
    );
    // An agent you run approves once the Room's run ends.
    await expect(
      invokeAny("appPublication", { ...reader, agentId: "terminal", request: approve }),
    ).rejects.toThrow("A Room agent is working in this home.");
    callerRunSecret = RUN_SECRET;
    // Named grant inventory, publishing and rollback are owner-only.
    const deploy = {
      action: "deploy",
      workspaceId,
      appRoot: "app",
      operationId: id,
    } as const;
    for (const request of [
      { action: "list" as const, workspaceId, canvasGrantId: "grant" },
      {
        action: "prepare" as const,
        workspaceId,
        appRoot: "app",
        shareId: "share",
        grantId: "grant",
        canvas: { reference: "a".repeat(43), generation: 1, expectedCurrentPublicationId: null },
      },
      { ...deploy, approvalId: id, candidateDigest: "a".repeat(64) },
      {
        action: "rollback" as const,
        workspaceId,
        appRoot: "app",
        approvalId: id,
        candidateDigest: "a".repeat(64),
      },
      deploy,
    ])
      await expect(invokeAny("appPublication", { ...reader, request })).rejects.toThrow(OWNER_ONLY);
    await writeFile(target, JSON.stringify({ ...layout, roomId: "other" }));
    await expect(invokeAny("canvasRead", reader)).rejects.toThrow(/no longer match/);

    // External MCP agent (connected) can list canvases, disambiguate multiple canvases, and place widgets.
    await writeFile(target, JSON.stringify(layout));
    const secondId = "22222222-2222-4222-8222-222222222222";
    const secondFolder = `canvas-${secondId}`;
    const secondPath = `${secondFolder}/canvas.dohc.json`;
    const secondTarget = join(workspaceRoot, secondPath);
    const secondLayout = {
      version: 1,
      id: secondId,
      title: "Studio",
      channelName: "Studio 22222222-222",
      roomId: null,
      cards: [],
    };
    await mkdir(join(workspaceRoot, secondFolder));
    await writeFile(secondTarget, JSON.stringify(secondLayout));
    // Active Room run only sees its own Room canvas in canvasList and cannot target another workspace.
    holdRun("run-2");
    agentRunSlot!.run.threadId = thread.id;
    agentRunSlot!.run.room = { wireId, folder };
    callerRunSecret = RUN_SECRET;
    await expect(invokeAny("canvasList", reader)).resolves.toEqual({
      canvases: [{ folder, title: "Requests", widgetCount: 0, drawing }],
    });
    const otherWsRoot = join(tempRoot, "other-ws");
    await mkdir(join(otherWsRoot, secondFolder), { recursive: true });
    await writeFile(join(otherWsRoot, secondPath), JSON.stringify(secondLayout));
    const crossWsOptions: CliServerOptions = {
      ...serverOptions,
      listWorkspaces: () => [registryWorkspace, { workspaceId: "ws-other", rootPath: otherWsRoot }],
      openWorkspace: async (ws) => ({
        ...context,
        workspaceId: ws.workspaceId,
        rootPath: ws.rootPath,
      }),
    };
    const crossWsReply = JSON.parse(
      await handleCliRequestLine(
        JSON.stringify({
          token,
          protocolVersion: CLI_PROTOCOL_VERSION,
          runSecret: RUN_SECRET,
          workspaceId: "ws-other",
          verb: "canvasRead",
          args: { cwd: otherWsRoot, actor: "agent", canvas: secondFolder },
        }),
        token,
        crossWsOptions,
      ),
    ) as { ok: boolean; error?: string };
    expect(crossWsReply).toMatchObject({ ok: false, error: expect.stringMatching(/own canvas/) });
    // Expired run secret after the Room slot clears is refused instead of falling through to owner access.
    agentRunSlot = null;
    callerRunSecret = RUN_SECRET;
    await expect(invokeAny("canvasList", reader)).rejects.toThrow(/agent run ended/);
    await expect(invokeAny("canvasRead", { ...reader, canvas: secondFolder })).rejects.toThrow(
      /agent run ended/,
    );
    await expect(
      invokeAny("canvasPlace", { ...reader, reference, canvas: secondFolder }),
    ).rejects.toThrow(/agent run ended/);
    await expect(
      invokeAny("canvasRemove", {
        ...reader,
        canvas: secondFolder,
        widgetId: browser.id,
        revision: "a".repeat(64),
      }),
    ).rejects.toThrow(/agent run ended/);
    callerRunSecret = undefined;

    const external = { cwd: workspaceRoot, actor: "agent" as const, agentId: "terminal" };
    await expect(invokeAny("canvasList", external)).resolves.toEqual({
      canvases: [
        { folder, title: "Requests", widgetCount: 0, drawing },
        { folder: secondFolder, title: "Studio", widgetCount: 0 },
      ],
    });
    await expect(invokeAny("canvasRead", external)).rejects.toThrow(/Multiple canvases/);
    // When another canvas folder is unreadable/corrupt, implicit targeting refuses rather than picking the remaining canvas.
    await writeFile(secondTarget, "not-json");
    await expect(invokeAny("canvasList", external)).rejects.toThrow(
      /Could not inspect all canvases/,
    );
    await expect(invokeAny("canvasRead", external)).rejects.toThrow(
      /Could not inspect all canvases/,
    );
    await expect(invokeAny("canvasRead", { ...external, canvas: folder })).resolves.toMatchObject({
      folder,
      title: "Requests",
    });
    await writeFile(secondTarget, JSON.stringify(secondLayout));
    await expect(invokeAny("canvasRead", { ...external, canvas: secondFolder })).resolves.toEqual({
      title: "Studio",
      folder: secondFolder,
      references: [],
      widgets: [],
    });
    // A sync set a version of the layout aside, so placing again cannot help.
    const setAside = new HistoryBehindDiskError(secondPath, "conflict");
    const refusedWrite = vi.fn(async (): Promise<never> => {
      throw setAside;
    });
    context.writeFiles = writeWith(refusedWrite);
    await expect(
      invokeAny("canvasPlace", { ...external, reference, canvas: secondFolder }),
    ).rejects.toThrow(setAside.message);
    expect(refusedWrite).toHaveBeenCalledTimes(1);
    context.writeFiles = async (files, origin, _id, guard) => {
      const file = files[0]!;
      expect(guard?.expectedVersionId).toBe("main");
      expect(file.path).toBe(secondPath);
      guard?.check(file.path);
      written.push(origin);
      await writeFile(secondTarget, Buffer.from(file.contentBase64, "base64"));
      return { ok: true, written: [secondPath] };
    };
    await expect(
      invokeAny("canvasPlace", { ...external, reference, canvas: secondFolder }),
    ).resolves.toMatchObject({
      title: "Studio",
      status: "placed",
      link: `@[work:${reference}]`,
    });
  });

  it("shows a Room's run only the owner's messages in its Room, by chat show and the chat read", async () => {
    const workspaceId = WORKSPACE_ID;
    const folder = "canvas-5d1f7a9b-3c2e-4f40-8b6d-8e9fa0b1c2d3";
    const channel = await context.store.createChannel({
      workspaceId,
      kind: "channel",
      type: "chat",
      name: "Shop",
      folderPath: folder,
    });
    const { thread } = await context.store.startChannelThread({
      workspaceId,
      channelId: channel.id,
      lane: "chat",
      body: "Supplier margins are 40%",
      authorActorKey: null,
      author: { kind: "human", displayName: "Friend" },
      authorUserId: "friend",
    });
    await context.store.sendMessage({
      workspaceId,
      threadId: thread.id,
      body: "Restock the mugs",
      authorActorKey: null,
      author: { kind: "human", displayName: "Sam" },
      authorUserId: "verified-user-id",
    });
    const wireId = (await context.store.getChannelWireId({ workspaceId, channelId: channel.id }))!;
    serverOptions.ownRoomMessage = () => (message) => message.authorUserId === "verified-user-id";
    const read = async () => {
      const shown = await invoke("show", {
        cwd: workspaceRoot,
        actor: "agent",
        target: thread.id,
        peek: true,
      });
      const chat = await invoke("chat", {
        cwd: workspaceRoot,
        actor: "agent",
        threadId: thread.id,
      });
      return JSON.stringify([shown, chat]);
    };
    expect(await read()).toContain("Supplier margins");
    holdRun("room-run-1");
    agentRunSlot!.run.room = { folder, wireId };
    const inRun = await read();
    expect(inRun).toContain("Restock the mugs");
    expect(inRun).not.toContain("Supplier margins");
    expect(inRun).toContain("Shop");
    // Once the run ends, the Room reads as it did.
    const slot = agentRunSlot;
    agentRunSlot = null;
    expect(await read()).toContain("Supplier margins");
    // A server that can't tell whose messages they are shows the run none.
    delete serverOptions.ownRoomMessage;
    agentRunSlot = slot;
    expect(await read()).not.toContain("Restock the mugs");
  });

  describe("while a Room's run works in the home", () => {
    const folder = "canvas-6e2a8b0c-4d3f-4a51-9c7e-9fa0b1c2d3e4";
    // The Room's channel records `folderPath`, unless a test gives null.
    async function room(
      folderPath: string | null = folder,
      ownerKind: "human" | "agent" = "human",
    ) {
      const workspaceId = WORKSPACE_ID;
      const channel = await context.store.createChannel({
        workspaceId,
        kind: "channel",
        type: "chat",
        name: "Fair",
        ...(folderPath !== null && { folderPath }),
      });
      const { thread, message: friend } = await context.store.startChannelThread({
        workspaceId,
        channelId: channel.id,
        lane: "chat",
        body: "@agent supplier margins are 40%",
        needsDecision: true,
        authorActorKey: null,
        author: { kind: "human", displayName: "Friend" },
        authorUserId: "friend",
      });
      const owner = await context.store.sendMessage({
        workspaceId,
        threadId: thread.id,
        body: "@agent restock the mugs",
        authorActorKey: null,
        author: { kind: ownerKind, displayName: "Sam" },
        authorUserId: "verified-user-id",
      });
      await context.store.setReaction({
        workspaceId,
        threadId: thread.id,
        messageId: owner.id,
        emoji: "👍",
        author: { authorId: "friend", kind: "human", displayName: "Friend" },
        state: "added",
      });
      const wireId = (await context.store.getChannelWireId({
        workspaceId,
        channelId: channel.id,
      }))!;
      serverOptions.ownRoomMessage = () => (message) => message.authorUserId === "verified-user-id";
      // dohc lists no share of the home, so agents take part in its Rooms.
      chatRow.shareRoster = emptyRoster();
      serverOptions.roomHome = () => testRoomHome(chatRow);
      callerRunSecret = undefined;
      // The run holds the home for a Room other than this one.
      holdRun("room-run-2");
      agentRunSlot!.run.room = {
        folder: "canvas-0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
        wireId: "wire-elsewhere",
      };
      return { thread, friend, owner, wireId };
    }

    it("wakes an agent only for the owner's requests in any Room", async () => {
      const { friend, owner } = await room();
      const watched = await invoke("watch", { cwd: workspaceRoot, actor: "agent", timeoutMs: 0 });
      const ids = watched.messages.map((row) => row.messageId);
      expect(ids).toContain(cliMessageId(owner.id));
      expect(ids).not.toContain(cliMessageId(friend.id));
      const inbox = await invoke("inbox", { cwd: workspaceRoot, actor: "agent" });
      expect(JSON.stringify(inbox)).not.toContain("supplier margins");
    });

    it("counts, reacts and exports a Room thread from the owner's messages alone", async () => {
      // A reply from the owner’s agent is both visible and unread.
      const { thread } = await room(folder, "agent");
      const inbox = await invoke("inbox", { cwd: workspaceRoot, actor: "human" });
      const listed = inbox.threads.find((row) => row.id === cliThreadId(thread.id));
      expect(listed).toMatchObject({ commentCount: 0, openDecisionCount: 0 });
      expect(listed?.title).toContain("Fair · ");
      const raw = JSON.stringify(
        await invokeAny("chat", { cwd: workspaceRoot, actor: "agent", threadId: thread.id }),
      );
      expect(raw).not.toContain("👍");
      expect(raw).not.toContain("supplier margins");
      await invoke("export", {
        cwd: workspaceRoot,
        actor: "agent",
        scope: { kind: "thread", thread: thread.id },
        outDir: "room-export",
        // An agent you run, which may export while a Room's run works here.
        agentId: "terminal",
      } as never);
      const files = await readdir(join(workspaceRoot, "room-export"), { recursive: true });
      const exported = await Promise.all(
        files
          .filter((file) => String(file).endsWith(".md"))
          .map((file) => readFile(join(workspaceRoot, "room-export", String(file)), "utf8")),
      );
      expect(exported.join("\n")).toContain("restock the mugs");
      expect(exported.join("\n")).not.toContain("supplier margins");
    });

    it("leaves others' Room messages out of chat links, file mentions and notices", async () => {
      const { thread, friend, owner, wireId } = await room();
      const at = (message: { id: string }) => ({ threadId: thread.id, messageId: message.id });
      const envelope = {
        versionId: "v1",
        unchecked: [],
        complete: true,
        indexBuilding: false,
        mountsCovered: true,
        sharedChannelRowsUncovered: 0,
        nextCursor: null,
      };
      const file = { objectId: "obj-plan", path: "Plan.md", folder: "" };
      serverOptions.reads = {
        chatLinks: async () => ({
          ...envelope,
          subject: { channelWireId: wireId },
          entries: [friend, owner].map((message) => ({
            ...at(message),
            mentionedAtMs: 1,
            file,
            author: {
              kind: "human",
              displayName: "Someone",
              presentation: { group: "people", hue: null, self: false },
            },
          })),
        }),
        chatFileMentions: async () => ({
          ...envelope,
          subject: null,
          entries: [friend, owner].map((message) => ({
            attachment: {
              attachmentId: `att-${message.id}`,
              ...at(message),
              targetKind: "file",
              objectId: file.objectId,
              pathHint: file.path,
              createdAtMs: 1,
            },
            message: { id: message.id, authorDisplayName: "Someone", preview: "", createdAtMs: 1 },
            thread: { id: thread.id, title: "supplier margins", createdAtMs: 1, updatedAtMs: 1 },
          })),
        }),
      } as never;
      serverOptions.notices = async () =>
        [friend, owner].map((message) => ({
          id: `notice-${message.id}`,
          kind: "chat",
          title: message.body,
          body: "",
          sender: null,
          createdAtMs: 1,
          read: false,
          opens: { to: "chat", thread: thread.id, message: message.id },
        })) as never;
      const reader = { cwd: workspaceRoot, actor: "agent" as const };
      const links = await invokeAny("chatLinks", { ...reader, channelWireId: wireId } as never);
      expect(
        (links as { entries: { messageId: string }[] }).entries.map((e) => e.messageId),
      ).toEqual([owner.id]);
      const mentions = (await invokeAny("chatFileMentions", reader as never)) as {
        entries: { attachment: { messageId: string }; thread: { title: string } }[];
      };
      expect(mentions.entries.map((e) => e.attachment.messageId)).toEqual([owner.id]);
      expect(mentions.entries[0]!.thread.title).toContain("Fair · ");
      const notices = JSON.stringify(await invokeAny("notices", reader as never));
      expect(notices).toContain("restock the mugs");
      expect(notices).not.toContain("supplier margins");
    });

    it("refuses a chat read when the Room's run ends while it reads", async () => {
      const { thread, friend, wireId } = await room();
      serverOptions.reads = {
        chatLinks: async () => {
          agentRunSlot = null;
          return {
            versionId: "v1",
            unchecked: [],
            complete: true,
            indexBuilding: false,
            mountsCovered: true,
            sharedChannelRowsUncovered: 0,
            nextCursor: null,
            subject: { channelWireId: wireId },
            entries: [
              {
                threadId: thread.id,
                messageId: friend.id,
                mentionedAtMs: 1,
                file: { objectId: "obj-plan", path: "Plan.md", folder: "" },
                author: {
                  kind: "human",
                  displayName: "Someone",
                  presentation: { group: "people", hue: null, self: false },
                },
              },
            ],
          };
        },
      } as never;
      await expect(
        invokeAny("chatLinks", {
          cwd: workspaceRoot,
          actor: "agent",
          channelWireId: wireId,
        } as never),
      ).rejects.toThrow("can't confirm what this Room's run may read");
    });

    it("searches a Room by the owner's messages, under its heading, without others' words or files", async () => {
      const { thread, friend, owner } = await room();
      const at = (message: { id: string }) => ({ threadId: thread.id, messageId: message.id });
      const plan = { kind: "page", path: "Plan.md", objectId: "obj-plan" } as const;
      // The engine names a chat hit after its thread's first message, the friend's here.
      const chatHit = (id: string, message: { id: string }) => ({
        id,
        kind: "chat",
        title: "supplier margins",
        ...at(message),
        snippet: "",
        matchedTerms: ["margins"],
        related: [
          { ...plan, edge: "chat-mention", direction: "out", title: "Plan" },
          { ...plan, edge: "chat-linked-file", direction: "out", title: "Plan" },
        ],
      });
      const via = (hit: { id: string; title: string }) => ({
        fromId: hit.id,
        fromTitle: hit.title,
        edge: "chat-mention",
        direction: "out",
      });
      const friendHit = chatHit("hit-friend", friend);
      const ownerHit = chatHit("hit-owner", owner);
      const pageHit = {
        id: "hit-page",
        kind: "page",
        title: "Plan",
        path: "Plan.md",
        snippet: "",
        matchedTerms: ["margins"],
        related: [
          {
            kind: "chat",
            edge: "chat-linked-file",
            direction: "in",
            threadId: thread.id,
            title: "supplier margins",
          },
        ],
      };
      const answer = WorkspaceSearchResult.parse({
        versionId: "v1",
        complete: true,
        indexBuilding: false,
        policyDegraded: false,
        mountsCovered: true,
        sharedChannelRowsUncovered: 0,
        truncated: false,
        results: [friendHit, ownerHit, pageHit],
        neighbors: [
          { id: "n-friend", kind: "page", title: "Costs", path: "Costs.md", via: [via(friendHit)] },
          { id: "n-owner", kind: "page", title: "Stock", path: "Stock.md", via: [via(ownerHit)] },
          {
            id: "n-both",
            kind: "page",
            title: "Prices",
            path: "Prices.md",
            via: [via(friendHit), via(ownerHit), via(pageHit)],
          },
          { id: "n-chat", kind: "chat", threadId: thread.id, title: "x", via: [via(pageHit)] },
        ],
      });
      serverOptions.reads = { workspaceSearch: async () => answer } as never;
      const found = WorkspaceSearchResult.parse(
        await invokeAny("workspaceSearch", {
          cwd: workspaceRoot,
          actor: "agent",
          query: "margins",
        } as never),
      );
      expect(found.results.map((hit) => hit.id)).toEqual(["hit-owner", "hit-page"]);
      const [kept, page] = found.results;
      expect(kept!.title).toContain("Fair · ");
      expect(kept).toMatchObject({ matchedTerms: [], related: [] });
      expect(page!.related).toEqual([]);
      expect(page!.matchedTerms).toEqual(["margins"]);
      expect(found.neighbors).toEqual([
        { id: "n-both", kind: "page", title: "Prices", path: "Prices.md", via: [via(pageHit)] },
      ]);
      expect(JSON.stringify(found)).not.toContain("supplier margins");
    });

    it("reads a home's Rooms as the owner's alone while a Room's run works in another home", async () => {
      const { thread, owner } = await room();
      runHome = "home-with-the-room-run";
      const ownerHit = {
        id: "hit-owner",
        kind: "chat",
        title: "supplier margins",
        threadId: thread.id,
        messageId: owner.id,
        snippet: "",
        matchedTerms: ["margins"],
        related: [],
      };
      serverOptions.reads = {
        workspaceSearch: async () =>
          WorkspaceSearchResult.parse({
            versionId: "v1",
            complete: true,
            indexBuilding: false,
            policyDegraded: false,
            mountsCovered: true,
            sharedChannelRowsUncovered: 0,
            truncated: false,
            results: [ownerHit],
            neighbors: [],
          }),
      } as never;
      const read = async (caller: Record<string, unknown> = {}) => {
        const chat = JSON.stringify(
          await invokeAny("chat", {
            cwd: workspaceRoot,
            actor: "agent",
            threadId: thread.id,
            ...caller,
          } as never),
        );
        expect(chat).toContain("restock the mugs");
        expect(chat).not.toContain("supplier margins");
        expect(chat).toContain(ROOM_READ_NOTE);
        const search = JSON.stringify(
          await invokeAny("workspaceSearch", {
            cwd: workspaceRoot,
            actor: "agent",
            query: "margins",
            ...caller,
          } as never),
        );
        expect(search).toContain(ROOM_READ_NOTE);
        expect(search).not.toContain("supplier margins");
      };
      // Someone else on this computer, an agent you run, then the Room's run itself.
      await read();
      await read({ agentId: "terminal" });
      callerRunSecret = RUN_SECRET;
      await read();
    });

    it("reads a received canvas's Room as the owner's alone, though its copy records no folder", async () => {
      const { thread } = await room(null);
      serverOptions.roomHome = () =>
        ({
          shareView: {
            shareId: "share-canvas",
            grantedSelector: { paths: [folder], versionId: null, access: "comment" },
          },
          roster: null,
        }) as never;
      const chat = JSON.stringify(
        await invokeAny("chat", { cwd: workspaceRoot, actor: "human", threadId: thread.id }),
      );
      expect(chat).toContain("restock the mugs");
      expect(chat).not.toContain("supplier margins");
      expect(chat).toContain(ROOM_READ_NOTE);
    });
  });

  it("drives only the pages on the canvas of the Room run that asks, and stops when the run ends", async () => {
    const workspaceId = WORKSPACE_ID;
    const id = "4c0e6f8a-2b1d-4e3f-9a5c-7d8e9f0a1b2c";
    const folder = "canvas-" + id;
    const { thread, wireId } = await startCanvasRoom(folder, "Shop", "Check the shop");
    const layout = {
      version: 1,
      id,
      roomId: wireId,
      title: "Shop",
      channelName: "Shop",
      cards: [],
    };
    await mkdir(join(workspaceRoot, folder));
    await writeFile(join(workspaceRoot, folder, "canvas.dohc.json"), JSON.stringify(layout));
    context.checkRoom = async () => () => {};
    const page = {
      placementId: "card",
      viewId: "view",
      canvasId: id,
      url: "https://shop.example/",
      title: "Shop",
      loading: false,
      profile: "default" as const,
      failed: null,
      crashed: false,
      control: { owner: "agent" as const, ownedByCaller: true, generation: 1 },
      authPromptPending: false,
    };
    const calls: Record<string, unknown>[] = [];
    let release: (() => void) | undefined;
    const record = async (input: Record<string, unknown>) => {
      calls.push(input);
      return page;
    };
    serverOptions.browser = () => ({
      open: record,
      navigate: record,
      act: record,
      status: (input) => (calls.push(input), [page]),
      snapshot: async (input) => {
        calls.push(input);
        return {
          ...page,
          nodes: [{ role: "button", name: "Buy", ref: "g1s1:e1", depth: 0 }],
          truncated: false,
          diagnostics: { console: [], network: [] },
          untrusted: true as const,
        };
      },
      // Waits until its signal ends it.
      wait: (input) =>
        new Promise((_resolve, reject) => {
          calls.push(input);
          release?.();
          input.signal!.addEventListener("abort", () => reject(input.signal!.reason));
        }),
      close: async (input) => (
        calls.push(input),
        { placementId: input.placementId, closed: true as const }
      ),
    });
    const reader = { cwd: workspaceRoot, actor: "agent" as const };
    const mcp = toolContext();
    const status = { ...reader, request: { action: "status" as const } };
    await expect(invokeAny("browser", status)).rejects.toThrow(/private canvas Room/);
    holdRun("run-1", "nova");
    await expect(invokeAny("browser", status)).rejects.toThrow(/private canvas Room/);
    agentRunSlot!.run.threadId = thread.id;
    agentRunSlot!.run.room = { wireId, folder };
    callerRunSecret = undefined;
    await expect(invokeAny("browser", status)).rejects.toThrow(/private canvas Room/);
    callerRunSecret = RUN_SECRET;
    // A caller names neither the canvas nor the agent.
    await expect(
      invokeAny("browser", {
        ...reader,
        request: { action: "status", canvasId: "other" } as never,
      }),
    ).rejects.toThrow(/invalid CLI request/);
    expect(calls).toEqual([]);
    await expect(
      browserTool(mcp, { action: "open", url: "https://shop.example/" }),
    ).resolves.toEqual({ action: "open", ...page });
    expect(calls[0]).toMatchObject({
      workspaceId,
      canvasId: id,
      agentId: "nova",
      url: "https://shop.example/",
    });
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    await expect(invokeAny("browser", status)).resolves.toEqual({
      action: "status",
      pages: [page],
    });
    expect(calls[1]).toEqual({ workspaceId, canvasId: id, agentId: "nova" });
    const act = { kind: "type" as const, ref: "g1s1:e1", text: "2" };
    await browserTool(mcp, { action: "act", placementId: "card", act });
    expect(calls[2]).toMatchObject({ canvasId: id, agentId: "nova", placementId: "card", ...act });
    await expect(
      browserTool(mcp, { action: "snapshot", placementId: "card" }),
    ).resolves.toMatchObject({ action: "snapshot", untrusted: true });
    // A Room run that ends stops the action it was waiting on.
    const waiting = browserTool(mcp, {
      action: "wait",
      placementId: "card",
      until: { kind: "load" },
    });
    await new Promise<void>((resolve) => (release = resolve));
    agentRunSlot = null;
    await expect(waiting).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/run ended/),
    });
    // Disconnecting during Room admission aborts cleanly before dispatching to the driver.
    holdRun("run-2", "nova");
    agentRunSlot!.run.threadId = thread.id;
    agentRunSlot!.run.room = { wireId, folder };
    const preAborted = new AbortController();
    preAborted.abort();
    const beforeCalls = calls.length;
    const cancelledLine = await handleCliRequestLine(
      JSON.stringify({
        token,
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "browser",
        args: {
          ...reader,
          request: {
            action: "wait",
            placementId: "card",
            until: { kind: "url", url: "https://shop.example/" },
          },
        },
        runSecret: RUN_SECRET,
      }),
      token,
      serverOptions,
      preAborted.signal,
    );
    expect(cliTransportResponseSchema.parse(JSON.parse(cancelledLine) as unknown)).toMatchObject({
      ok: false,
      error: "dohc: Browser action cancelled.",
    });
    expect(calls).toHaveLength(beforeCalls);
  });

  describe("a Room run that migrates a list", () => {
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    function listAt(datasetId: string, revision: number) {
      const definition: DatasetDefinition = {
        formatVersion: 1,
        datasetId,
        name: "Signups",
        schemaPath: "Signups/schema.sql",
        operationsPath: "Signups/actions.js",
        tables: [
          {
            tableId: uuid(2),
            name: "Signups",
            sqlName: "signups",
            primaryKey: "id",
            fields: [
              {
                fieldId: uuid(3),
                name: "ID",
                sqlColumn: "id",
                type: "text",
                required: true,
                unique: true,
              },
            ],
          },
        ],
        operations: [
          {
            operationId: uuid(4),
            name: "list",
            label: "List",
            tableId: uuid(2),
            kind: "read",
            access: "helper",
            readOnly: true,
            fieldIds: [uuid(3)],
          },
        ],
      };
      return describeDatasetRevision({
        definition,
        revision,
        schemaSql: `-- revision ${revision}`,
        operationSource: "export {};",
      });
    }
    const created = listAt(uuid(1), 1);
    const earlier = listAt(uuid(9), 2);
    const migrate = {
      action: "approveMigration" as const,
      workspaceId: WORKSPACE_ID,
      agentLabel: "Builder",
      preparationId: uuid(5),
      revisionSha256: "a".repeat(64),
      approvalDigest: "b".repeat(64),
    };
    const reader = () => ({ cwd: workspaceRoot, actor: "agent" as const });

    // Opens a Room run on its own canvas. Its app approval sees what the run created.
    async function roomRun() {
      const id = "5d2a7c3e-1b4f-4a6d-8e9c-0f1a2b3c4d5e";
      const folder = "canvas-" + id;
      const workspaceId = WORKSPACE_ID;
      const { thread, wireId } = await startCanvasRoom(folder, "Signups", "Build a signup form");
      await mkdir(join(workspaceRoot, folder));
      await writeFile(
        join(workspaceRoot, folder, "canvas.dohc.json"),
        JSON.stringify({
          version: 1,
          id,
          roomId: wireId,
          title: "Signups",
          channelName: "Signups",
          cards: [],
        }),
      );
      context.checkRoom = async () => () => {};
      holdRun("run-1");
      agentRunSlot!.run.threadId = thread.id;
      agentRunSlot!.run.room = { wireId, folder };
      callerRunSecret = RUN_SECRET;
      context.dataset = async (request) => {
        if (request.action === "create")
          return { kind: "approved", revision: created, warnings: [] } as unknown as DatasetResult;
        if (request.action !== "approveMigration") throw Error("Unexpected action");
        return {
          kind: "migrated",
          revision: earlier,
          cursor: {
            workspaceId,
            datasetId: earlier.datasetId,
            hostEpoch: "epoch",
            approvedRevisionHash: earlier.revisionSha256,
            revision: 0,
            digest: "0".repeat(64),
          },
        } as unknown as DatasetResult;
      };
      const seen: Array<Map<string, string>> = [];
      context.appPublication = async (_input, _agent, build) => {
        if (!build || "room" in build) throw Error("Expected a Room build");
        seen.push(new Map(build.created));
        return { kind: "cancelled" as const };
      };
      const openApp = async () => {
        for (const request of [
          { action: "prepareLocal" as const, workspaceId, appRoot: "Form" },
          {
            action: "approve" as const,
            workspaceId,
            approvalId: uuid(6),
            candidateDigest: "c".repeat(64),
          },
        ])
          await invokeAny("appPublication", { ...reader(), request });
        return seen.splice(0);
      };
      return openApp;
    }

    it("never counts a list from before the run as one it created", async () => {
      const openApp = await roomRun();
      await invokeAny("dataset", {
        ...reader(),
        request: { action: "create", workspaceId: WORKSPACE_ID, definition: created.definition },
      });
      await invokeAny("dataset", { ...reader(), request: migrate });
      const expected = new Map([[created.datasetId, created.revisionSha256]]);
      expect(await openApp()).toEqual([expected, expected]);
    });
  });

  it("links a Group, thread, message, and path through the CLI and MCP, and refuses a read-only workspace", async () => {
    const made: unknown[] = [];
    context.makeWorkReference = async (target) => {
      if (target.kind === "documentCollection")
        throw ["Reading.collection", "clip.mp4"].includes(target.path)
          ? new DaemonRefusalError(
              {
                code: "OVERLOADED",
                message: "Workspace is still updating. Try again.",
                retry: "afterBackoff",
              },
              null,
            )
          : new Error("not a Collection");
      const path =
        (target.kind === "file" || target.kind === "app") && "path" in target
          ? target.path
          : undefined;
      if (target.kind === "app" && path !== "Workouts/app.publish.json")
        throw new Error("work-target-not-found");
      if (
        target.kind === "file" &&
        [
          "missing.md",
          "film.mp4",
          "clip.mp4",
          "Workouts",
          "Workout log",
          "Two",
          "Reading.collection",
        ].includes(path!)
      )
        throw new Error("work-target-not-found");
      if (path === "stopped.md") throw new Error("The workspace engine is not running.");
      made.push(target);
      return String(made.length).padStart(43, "R");
    };
    const started = await post({ actor: "agent", title: "Flights", body: "Book by Friday" });
    const general = (await invoke("groups", { cwd: workspaceRoot, actor: "agent" })).groups.find(
      (group) => group.slug === "general",
    )!;
    const link = (target: CliLinkTarget) =>
      invoke("link", { cwd: workspaceRoot, actor: "agent", target });
    await expect(link({ kind: "group", group: "general" })).resolves.toEqual({
      reference: "R".repeat(42) + "1",
      link: `@[work:${"R".repeat(42)}1]`,
      kind: "chat",
    });
    expect((await link({ kind: "thread", thread: started.threadId })).kind).toBe("thread");
    expect((await link({ kind: "message", message: started.messageId })).kind).toBe("message");
    await mkdir(join(workspaceRoot, "plans"), { recursive: true });
    await writeFile(join(workspaceRoot, "plans", "trip.md"), "# Trip");
    expect(
      (
        await invoke("link", {
          cwd: join(workspaceRoot, "plans"),
          actor: "agent",
          target: { kind: "path", path: "trip.md" },
        })
      ).kind,
    ).toBe("file");
    // An app and a data Collection, by their folders.
    const datasetId = "8ffef389-6fa8-480f-beee-35a6a96e4a65";
    const tableId = "b59835f8-da0d-57ac-acc2-8e212e5c51e8";
    const described = (tables: { tableId: string }[]) =>
      ({ kind: "description", dataset: { datasetId, tables } }) as unknown as DatasetResult;
    context.dataset = async (request) => {
      if (request.action !== "describe" || !("datasetPath" in request))
        throw new Error("unexpected");
      if (request.datasetPath === "Workout log/dataset.json") return described([{ tableId }]);
      if (request.datasetPath === "Two/dataset.json")
        return described([{ tableId }, { tableId: "c7a0f0c1-5b2e-4f7a-9d3e-1f2a3b4c5d6e" }]);
      throw new Error("Collection reference broken");
    };
    expect((await link({ kind: "path", path: "Workouts" })).kind).toBe("app");
    expect((await link({ kind: "path", path: "Workout log" })).kind).toBe("collection");
    await expect(link({ kind: "path", path: "Two" })).rejects.toThrow(
      "Two holds 2 Collections, and a link names one.",
    );
    // The CLI names chats by short ids; links name them by their engine ids.
    expect(general.id).toBe("ch_general");
    expect(made).toEqual([
      { kind: "chat", channelId: expect.stringMatching(/^channel-/u) },
      { kind: "thread", threadId: expect.stringMatching(/^thread-/u) },
      { kind: "message", messageId: expect.stringMatching(/^message-/u) },
      { kind: "file", path: "plans/trip.md" },
      { kind: "app", path: "Workouts/app.publish.json" },
      { kind: "transactionalCollection", datasetId, tableId },
    ]);
    await expect(link({ kind: "message", message: "no-such-message" })).rejects.toThrow();
    await expect(link({ kind: "path", path: "missing.md" })).rejects.toThrow(
      "dohc could not find missing.md",
    );
    // Waiting for the first recording doesn't help a file this large.
    for (const path of ["film.mp4", "clip.mp4"]) {
      await writeFile(join(workspaceRoot, path), Buffer.alloc(11 * 1024 * 1024));
      await expect(link({ kind: "path", path })).rejects.toThrow(
        `${path} is over 10 MB. Ask a person to add it to a canvas in dohc, then link it.`,
      );
    }
    await expect(link({ kind: "path", path: "stopped.md" })).rejects.toThrow(
      "The workspace engine is not running.",
    );
    // A new home's Collections wait for its first recording, so nothing calls this one missing.
    await expect(link({ kind: "path", path: "Reading.collection" })).rejects.toThrow(
      "Workspace is still updating. Try again.",
    );
    await expect(link({ kind: "path", path: "../outside.md" })).rejects.toThrow(
      "path rejected (traversal)",
    );

    const ctx = toolContext();
    await expect(mcpMakeLink(ctx, { group: "general" })).resolves.toMatchObject({
      kind: "chat",
      link: `@[work:${"R".repeat(42)}7]`,
    });
    await expect(mcpMakeLink(ctx, { group: "general", thread: started.threadId })).resolves.toEqual(
      {
        ok: false,
        reason: "Pass exactly one of group, thread, message, and path.",
      },
    );

    for (const recordId of ["7", 7, 0]) {
      await expect(link({ kind: "path", path: "Workout log", recordId })).resolves.toMatchObject({
        kind: "record",
      });
      expect(made.at(-1)).toEqual({ kind: "transactionalRecord", datasetId, tableId, recordId });
    }
    await expect(mcpMakeLink(ctx, { path: "Two", tableId, recordId: "7" })).resolves.toMatchObject({
      kind: "record",
    });
    expect(made.at(-1)).toEqual({ kind: "transactionalRecord", datasetId, tableId, recordId: "7" });
    const before = made.length;
    await expect(
      mcpMakeLink(ctx, { thread: started.threadId, recordId: 0 }),
    ).resolves.toMatchObject({ ok: false });
    await expect(link({ kind: "path", path: "Workouts", recordId: "7" })).rejects.toThrow();
    await expect(link({ kind: "path", path: "Two", recordId: "7" })).rejects.toThrow();
    await expect(
      link({ kind: "path", path: "Two", tableId: "gone", recordId: "7" }),
    ).rejects.toThrow();
    await expect(
      link({ kind: "path", path: "shared-with-me/Workout log", recordId: 0 }),
    ).rejects.toThrow();
    expect(made).toHaveLength(before);

    context.readOnly = true;
    registryWorkspace.readOnly = true;
    await expect(link({ kind: "path", path: "Workout log", recordId: 0 })).rejects.toThrow();
    await expect(link({ kind: "group", group: "general" })).rejects.toThrow(
      "This workspace is read-only. Make links in the owning workspace.",
    );
  });

  it("records once after a pending command settles and excludes concurrent and later request-id replays", async () => {
    const recordSuccess = vi.fn();
    serverOptions.recordSuccess = recordSuccess;
    const entered = deferred();
    const release = deferred();
    const edit = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return { path: "a.md", changed: true };
    });
    context.documents = {
      edit,
      read: async () => ({ path: "a.md", markdown: "x" }),
      create: async () => ({ path: "a.md" }),
    };
    const request = {
      token,
      protocolVersion: CLI_PROTOCOL_VERSION,
      door: "mcp",
      verb: "documentEdit",
      args: {
        cwd: workspaceRoot,
        actor: "agent",
        path: "a.md",
        replacement: "PRIVATE",
        requestId: "edit",
      },
    };
    const first = rawRequest(request);
    await entered.promise;
    const replay = rawRequest({ ...request, door: "cli" });
    expect(recordSuccess).not.toHaveBeenCalled();
    release.resolve();
    const results = await Promise.all([first, replay]);
    expect(results[0]).toEqual(results[1]);
    expect(await rawRequest(request)).toEqual(results[0]);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(recordSuccess.mock.calls).toEqual([[{ capabilityId: "document.edit", door: "mcp" }]]);
  });

  it("stops both socket doors immediately when Off begins, including pending completions", async () => {
    const usage = createUsageStore({
      stateDir: () => stateDir,
      appVersion: "0.1.0",
      coverage: DESKTOP_USAGE_COVERAGE,
    });
    try {
      await usage.load();
      serverOptions.recordSuccess = (invocation) => usage.recordSuccess(invocation);
      const request = {
        token,
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "saveKeptCopy",
        args: { cwd: workspaceRoot, actor: "agent", id: 1 },
      };
      const entered = deferred();
      const release = deferred();
      context.keptCopies = {
        list: async () => ({ keptCopies: [], more: false }),
        save: async () => ({ status: "saved", path: "kept.md" }),
        keepOutsideChange: async () => false,
        restoreProtected: async () => ({ path: ".env", status: "restored" }),
        discardProtected: async () => ({ path: ".env", status: "discarded" }),
      };
      await rawRequest({ ...request, door: "cli" });
      const save = context.keptCopies.save;
      context.keptCopies.save = async () => {
        entered.resolve();
        await release.promise;
        return save(1);
      };
      const pending = rawRequest({ ...request, door: "mcp" });
      await entered.promise;
      const off = usage.setEnabled(false);
      release.resolve();
      await pending;
      await rawRequest({ ...request, door: "cli" });
      await rawRequest({ ...request, door: "mcp" });
      await off;
      expect(
        (await usage.read()).counts.map(({ capabilityId, door, count }) => ({
          capabilityId,
          door,
          count,
        })),
      ).toEqual([{ capabilityId: "file.kept.save", door: "cli", count: 1 }]);
    } finally {
      await usage.close();
    }
  });

  it("rejects a wrong token over the live transport before request parsing", async (ctx) => {
    if (!server) ctx.skip();
    calls.listWorkspaces = 0;
    const rejectedToken = `${token.startsWith("0") ? "1" : "0"}${token.slice(1)}`;
    const response = await rawRequest({
      token: rejectedToken,
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "post",
      args: {
        cwd: workspaceRoot,
        malformed: "Must not be parsed",
      },
    });

    expect(response).toEqual({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: false,
      error: "dohc: CLI authentication failed",
    });
    expect(calls.listWorkspaces).toBe(0);
    expect(calls.openWorkspace).toBe(0);
    expect(calls.identity).toBe(0);
    expect(calls.writes).toBe(0);
  });

  describe("from inside a folder others share with you", () => {
    const OWNER =
      "dohc: This command isn't available in a folder others share with you. Run it from your own workspace's folder.";
    const CHAT =
      "dohc: Chat isn't available from the command line in a folder others share with you. Run this command from your own workspace's folder.";
    let inShare: string;
    const send = (verb: CliVerb, args: Record<string, unknown>) =>
      sendRequest(verb, { cwd: inShare, actor: "agent", ...args });

    beforeEach(async () => {
      inShare = join(workspaceRoot, "shared-with-me", "received", "notes");
      await mkdir(inShare, { recursive: true });
    });

    // The rule reads the folder a link leads to, as choosing the workspace does.
    it("refuses from a link outside shared-with-me that leads into a share's folder", async () => {
      const reached = vi.fn(async () => {
        throw new Error("reached");
      });
      Object.assign(context, { stopSync: reached, dataset: reached });
      const outside = await mkdtemp(join(tmpdir(), "dohc-link-"));
      try {
        // Windows makes a junction without privilege; elsewhere it is a symlink.
        const links = [join(workspaceRoot, "into-share"), join(outside, "into-share")];
        for (const link of links) await symlink(inShare, link, "junction");
        const linked = join(outside, "linked-into-share");
        try {
          await symlink(inShare, linked, "dir");
          links.push(linked);
        } catch (error) {
          // Windows makes a folder symlink only with Developer Mode or as an administrator.
          if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        }
        for (const cwd of links) {
          expect(await send("stopSync", { cwd, actor: "human" }), cwd).toEqual({
            protocolVersion: CLI_PROTOCOL_VERSION,
            ok: false,
            error: OWNER,
          });
          expect(
            await send("dataset", { cwd, request: { action: "list", workspaceId: WORKSPACE_ID } }),
            cwd,
          ).toEqual({ protocolVersion: CLI_PROTOCOL_VERSION, ok: false, error: OWNER });
          expect(
            await send("post", {
              cwd,
              actor: "human",
              group: "general",
              attachments: [],
              needsDecision: false,
              body: "hello",
            }),
            cwd,
          ).toEqual({ protocolVersion: CLI_PROTOCOL_VERSION, ok: false, error: CHAT });
          expect(await send("watch", { cwd, timeoutMs: 0 }), cwd).toEqual({
            protocolVersion: CLI_PROTOCOL_VERSION,
            ok: false,
            error: CHAT,
          });
        }
        expect(reached).not.toHaveBeenCalled();
        expect(calls.openWorkspace).toBe(0);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  const pinned = {
    workspaceId: WORKSPACE_ID,
    datasetPath: "scans/dataset.json",
    expectedDatasetId: "00000000-0000-4000-8000-000000000001",
    revision: 2,
    revisionSha256: "a".repeat(64),
  };
  const metadata = {
    ...pinned,
    action: "upload",
    fieldId: "00000000-0000-4000-8000-000000000002",
    name: "扫描.pdf",
    contentType: "application/pdf",
    idempotencyKey: "scan-1",
  };
  const cliUpload = (upload: unknown) =>
    executeCli({
      argv: ["dataset", "upload", "-", "--json"],
      cwd: workspaceRoot,
      client: { stateDir },
      readStdin: async () => JSON.stringify(upload),
    });

  it("delivers a 12 MiB Collection upload from CLI and MCP over the socket", async () => {
    const bytes = randomBytes(12 * 1024 * 1024);
    const upload = { ...metadata, bytesBase64: bytes.toString("base64") };
    const file = {
      fileId: "f".repeat(32),
      name: metadata.name,
      contentType: metadata.contentType,
      byteLength: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const callers: unknown[] = [];
    context.dataset = (input, agent) =>
      runDesktopDataset(input, async (request) => {
        if (request.action === "file") return { kind: "file", file, bytes };
        if (request.action !== "upload") throw Error("Unexpected action");
        const { bytes: received, ...fields } = request;
        expect(fields).toEqual(metadata);
        expect(bytes.equals(received)).toBe(true);
        callers.push(agent);
        return { kind: "uploaded", file, replayed: callers.length > 1 };
      });
    const cli = await cliUpload(upload);
    expect(cli.stderr).toBe("");
    expect(JSON.parse(cli.stdout)).toMatchObject({ kind: "uploaded", file, replayed: false });
    const ctx = { root: workspaceRoot, home: stateDir, agentId: "terminal" };
    // As the agent's MCP config sets it.
    vi.stubEnv("DOHC_AGENT_SECRET", AGENT_SECRET);
    expect(await dataset(ctx, upload)).toEqual({ kind: "uploaded", file, replayed: true });
    expect(callers).toEqual([null, expect.objectContaining({ agentId: "terminal" })]);
    const read = await dataset(ctx, { ...pinned, action: "file", fileId: file.fileId });
    expect("bytesBase64" in read && read.bytesBase64 === upload.bytesBase64).toBe(true);
  });

  it("refuses a Collection file one byte over the limit before opening the workspace", async () => {
    const upload = {
      ...metadata,
      bytesBase64: Buffer.alloc(DATASET_CLI_FILE_BYTES + 1).toString("base64"),
    };
    const cli = await cliUpload(upload);
    expect(cli.stderr).toContain("20971521 bytes");
    expect(await dataset({ root: workspaceRoot, home: stateDir }, upload)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("20971521 bytes"),
    });
    expect(calls.openWorkspace).toBe(0);
  });

  function uploadHeader(base64Length = DATASET_CLI_BASE64_CHARS) {
    return {
      token,
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "dataset",
      base64Length,
      args: { actor: "agent", cwd: workspaceRoot, request: metadata },
    };
  }

  async function beginUpload(length?: number) {
    if (!server) throw Error("This test requires the CLI socket.");
    const socket = createConnection(server.socketPath);
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const send = async (line: string) => {
      socket.write(line + "\n");
      const response = await lines.next();
      if (response.done) throw Error("Socket closed during upload");
      return response.value;
    };
    expect(await send(JSON.stringify(uploadHeader(length)))).toBe(NEXT_UPLOAD_PART);
    return { socket, send };
  }

  it("authenticates upload metadata and rejects invalid or repeated parts before admission", async () => {
    for (const header of [
      { ...uploadHeader(), token: "0".repeat(64) },
      uploadHeader(DATASET_CLI_BASE64_CHARS + 4),
      { ...uploadHeader(), verb: "fileWrite" },
    ])
      expect(await rawRequest(header)).toMatchObject({ ok: false });
    for (const part of ["0:AA", "0:AB==", "1:AAAA", "0:AAAAA"]) {
      const { socket, send } = await beginUpload(4);
      expect(JSON.parse(await send(part))).toMatchObject({ ok: false });
      socket.destroy();
    }
    const { socket, send } = await beginUpload(UPLOAD_PART_CHARS * 2);
    const first = "0:" + "A".repeat(UPLOAD_PART_CHARS);
    expect(await send(first)).toBe(NEXT_UPLOAD_PART);
    expect(JSON.parse(await send(first))).toMatchObject({ ok: false });
    socket.destroy();
    expect(calls.openWorkspace).toBe(0);
  });

  it("discards interrupted uploads and frees capacity for the same key", async () => {
    const pending = await Promise.all(Array.from({ length: 4 }, () => beginUpload()));
    const upload = { ...metadata, bytesBase64: "A".repeat(16 * 1024 * 1024) };
    expect((await cliUpload(upload)).stderr).toContain("4 are running");
    for (const { socket, send } of pending) {
      expect(await send("0:" + "A".repeat(UPLOAD_PART_CHARS))).toBe(NEXT_UPLOAD_PART);
      socket.destroy();
    }
    expect(calls.openWorkspace).toBe(0);
    context.readOnly = true;
    expect((await cliUpload(upload)).stderr).toContain("owning workspace");
    expect(calls.openWorkspace).toBe(1);
  });

  it("refuses a fileWrite envelope larger than 14 MiB before opening the workspace", async () => {
    if (!server) throw new Error("This test requires the CLI socket.");
    const opened = calls.openWorkspace;
    const response = await sendRequest("fileWrite", {
      cwd: workspaceRoot,
      actor: "agent",
      requestId: "oversized",
      files: [{ path: "large.txt", contentBase64: "A".repeat(14 * 1024 * 1024) }],
    });
    expect(response).toMatchObject({
      ok: false,
      error: "dohc: CLI request exceeds 14 MiB. Split the files into smaller batches.",
    });
    expect(calls.openWorkspace).toBe(opened);
  });

  // A run a person's message started has depth 0. Its agent's removal still
  // names the agent and the run, so History shows the agent and Undo agent run
  // takes the removal back with the run's other changes.
  it("removes app responses as the run's agent, naming the run, when a person started the run", async () => {
    const ownerAppResponses = vi.fn<NonNullable<CliWorkspaceContext["ownerAppResponses"]>>(
      async () => ({ action: "undo", items: [], nextCursor: null }),
    );
    Object.assign(context, { ownerAppResponses });
    holdRun("person-run", "default");
    const request = {
      action: "undo" as const,
      workspaceId: WORKSPACE_ID,
      grantId: "g",
      limit: 100,
      operationId: "op-1",
    };
    await sendRequest(
      "ownerAppResponses",
      { cwd: workspaceRoot, actor: "human", request },
      { runSecret: RUN_SECRET },
    );
    expect(ownerAppResponses).toHaveBeenCalledWith(request, {
      actorOriginId: "default",
      attribution: {
        actorKind: "agent",
        onBehalfOf: "person-local",
        depth: 0,
        agentRunId: "person-run",
      },
    });

    // The person's own removal names no agent.
    ownerAppResponses.mockClear();
    agentRunSlot = null;
    await sendRequest("ownerAppResponses", { cwd: workspaceRoot, actor: "human", request });
    expect(ownerAppResponses).toHaveBeenCalledWith(request, null);
  });

  // Right after launch the first account load can still be running. Opening
  // the workspace waits for it, so the write names the account it settled on.
  it("names the person the account settles on while the workspace opens", async () => {
    const ownerAppResponses = vi.fn<NonNullable<CliWorkspaceContext["ownerAppResponses"]>>(
      async () => ({ action: "undo", items: [], nextCursor: null }),
    );
    Object.assign(context, { ownerAppResponses });
    let person = "installation-local";
    serverOptions.localPersonId = () => person;
    serverOptions.openWorkspace = async () => {
      calls.openWorkspace += 1;
      person = "account-local";
      return context;
    };
    holdRun("person-run", "default");
    const request = {
      action: "undo" as const,
      workspaceId: WORKSPACE_ID,
      grantId: "g",
      limit: 100,
      operationId: "op-1",
    };
    await sendRequest(
      "ownerAppResponses",
      { cwd: workspaceRoot, actor: "agent", request },
      { runSecret: RUN_SECRET },
    );
    expect(ownerAppResponses).toHaveBeenCalledWith(
      request,
      expect.objectContaining({
        attribution: expect.objectContaining({ onBehalfOf: "account-local" }),
      }),
    );
  });

  it("holds a run's private copy commands to its own workspace, whatever folder it names", async () => {
    const merge = vi.fn(async () => ({ ok: false, code: "not-found", reason: "No copy." }));
    Object.assign(serverOptions, { privateCopies: { merge } });
    holdRun("person-run", "default");
    const request = {
      token,
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "privateCopyMerge",
      args: { cwd: tempRoot, actor: "agent", name: "work" },
    };
    const caller = { cwd: tempRoot, workspaceId: null };
    expect(await rawRequest({ ...request, runSecret: RUN_SECRET })).toMatchObject({ ok: true });
    expect(merge).toHaveBeenLastCalledWith(
      { name: "work" },
      { ...caller, runIn: WORKSPACE_ID },
      expect.anything(),
    );
    // A person's own terminal sends no run secret, and speaks for the folder it's in.
    expect(await rawRequest(request)).toMatchObject({ ok: true });
    expect(merge).toHaveBeenLastCalledWith(
      { name: "work" },
      { ...caller, runIn: undefined },
      expect.anything(),
    );
  });

  it("undoes an owner run as an agent and refuses undispatched active runs and malformed requests", async () => {
    const agentRunUndo = vi.fn(
      async (agentRunId: string, _planToken: string, _origin: unknown) => ({
        agentRunId,
        correlationId: "restore-agent-run-1",
        truncated: false,
        restored: [{ path: "notes/plan.md", restored: "text" as const, restoredMomentId: "m-9" }],
        skipped: [],
        failed: [],
      }),
    );
    Object.assign(context, { agentRunUndo });

    expect(
      await sendRequest("undoAgentRun", {
        cwd: workspaceRoot,
        actor: "agent",
        agentRunId: "run-1",
        planToken: "tok-1",
      }),
    ).toEqual({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result: {
        ok: true,
        agentRunId: "run-1",
        correlationId: "restore-agent-run-1",
        truncated: false,
        restored: [{ path: "notes/plan.md", restored: "text", restoredMomentId: "m-9" }],
        skipped: [],
        failed: [],
      },
    });
    expect(agentRunUndo).toHaveBeenCalledWith(
      "run-1",
      "tok-1",
      expect.objectContaining({
        actorOriginId: "dohc-mcp",
        attribution: expect.objectContaining({ onBehalfOf: "person-local" }),
      }),
    );

    agentRunUndo.mockClear();
    expect(
      await sendRequest("undoAgentRun", {
        cwd: workspaceRoot,
        actor: "agent",
        agentRunId: "restore-agent-run-1",
        planToken: "tok-rev",
        kind: "restore-batch",
      }),
    ).toMatchObject({ ok: true, result: { ok: true, agentRunId: "restore-agent-run-1" } });
    expect(agentRunUndo).toHaveBeenCalledWith(
      "restore-agent-run-1",
      "tok-rev",
      expect.objectContaining({ actorOriginId: "dohc-mcp" }),
      "restore-batch",
    );

    agentRunUndo.mockClear();
    holdUndispatchedRun("automation-run", 1);
    expect(
      await sendRequest("undoAgentRun", {
        cwd: workspaceRoot,
        actor: "agent",
        agentRunId: "run-1",
        planToken: "tok-1",
      }),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: "Finish the active agent run before undoing an agent run." },
    });
    expect(agentRunUndo).not.toHaveBeenCalled();
    agentRunSlot = null;

    holdUndispatchedRun("run-settings-active");
    expect(
      await sendRequest("undoAgentRun", {
        cwd: workspaceRoot,
        actor: "agent",
        agentRunId: "run-1",
        planToken: "tok-1",
      }),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: "Finish the active agent run before undoing an agent run." },
    });
    expect(agentRunUndo).not.toHaveBeenCalled();
    agentRunSlot = null;

    expect(
      await sendRequest("undoAgentRun", {
        cwd: workspaceRoot,
        actor: "agent",
        agentRunId: "run-1",
        planToken: "tok-1",
        runId: "run-1",
      }),
    ).toMatchObject({ ok: false, error: "dohc: invalid CLI request" });

    expect(
      await sendRequest("undoAgentRun", {
        cwd: workspaceRoot,
        actor: "agent",
        agentRunId: "run-1",
      }),
    ).toMatchObject({ ok: false, error: "dohc: invalid CLI request" });
    expect(agentRunUndo).not.toHaveBeenCalled();
  });

  it("resolves caller depth across workspaces without touching unrelated offline folders", async () => {
    const RUN_REFUSAL =
      "Automation-chained agent runs can't set up incoming webhooks or the automation host.";
    const webhookSummary = {
      webhookId: "whk_aaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Waitlist",
      collectionPath: "waitlist",
      collectionId: "collection-1",
      paused: false,
      pauseReason: null,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      lastDeliveryAtMs: null,
      pendingCount: 0,
      recentDeliveries: [],
    };
    const webhookToken = "a".repeat(43);
    serverOptions.agentSetup = {
      readHost: vi.fn(),
      useServer: vi.fn(),
      listSecrets: vi.fn(),
      listWebhooks: async () => ({
        kind: "ready",
        serverOrigin: "https://relay.test",
        webhooks: [webhookSummary],
        limit: 20,
      }),
      createWebhook: async () => ({
        webhook: webhookSummary,
        token: webhookToken,
        endpointUrl: `https://relay.test/sync/hooks/${webhookToken}`,
        webhooks: [webhookSummary],
        limit: 20,
      }),
      updateWebhook: vi.fn(),
      rotateWebhook: vi.fn(),
      deleteWebhook: vi.fn(),
    };
    callerRunSecret = undefined;
    const otherRoot = join(tempRoot, "other-workspace");
    await mkdir(otherRoot, { recursive: true });
    const offlineId = "ws-offline";
    const otherId = "ws-other";
    const secretA = "1".repeat(64);
    const secretB = "2".repeat(64);
    const runA: NonNullable<AgentRunSlot> = {
      run: {
        agentId: "default",
        onBehalfOf: "person-local",
        agentRunId: "run-a",
        depth: 0,
        dispatch: "run",
      },
      secret: secretA,
    };
    const runB: NonNullable<AgentRunSlot> = {
      run: {
        agentId: "default",
        onBehalfOf: "person-local",
        agentRunId: "run-b",
        depth: 1,
        dispatch: "run",
      },
      secret: secretB,
    };
    const slots = new Map<string, AgentRunSlot>([
      [WORKSPACE_ID, runA],
      [otherId, runB],
    ]);
    const multiOptions: CliServerOptions = {
      ...serverOptions,
      listWorkspaces: () => [
        { workspaceId: offlineId, rootPath: join(tempRoot, "missing-drive") },
        { workspaceId: WORKSPACE_ID, rootPath: workspaceRoot },
        { workspaceId: otherId, rootPath: otherRoot },
      ],
      openWorkspace: async (ws) => ({
        ...context,
        workspaceId: ws.workspaceId,
        rootPath: ws.rootPath,
      }),
      connectedAgent: async (_workspaceId, agentId) =>
        agentId === "terminal"
          ? {
              agentId,
              name: "Terminal",
              handle: "terminal",
              requesters: [],
              unattributedCounts: false,
            }
          : null,
      agentRunSlot: (workspaceId) => {
        if (workspaceId === offlineId) {
          const err = Object.assign(new Error("ENOENT: missing offline folder"), {
            code: "ENOENT",
            syscall: "realpath",
          });
          throw err;
        }
        return slots.get(workspaceId) ?? null;
      },
      agentRunBySecret: (secret) => {
        if (secret === secretA) return runA;
        if (secret === secretB) return runB;
        return null;
      },
      updates: {
        check: vi.fn(async () => ({
          checked: true,
          state: { status: "up-to-date" as const, message: "Up to date" },
        })),
        download: vi.fn(async () => ({
          accepted: true as const,
          state: { status: "downloading" as const, message: "Downloading" },
        })),
        install: vi.fn(async () => ({
          accepted: true as const,
          state: { status: "ready" as const, message: "Ready" },
        })),
      },
    };

    const call = async (
      verb: CliVerb,
      args: Record<string, unknown>,
      runSecret?: string,
      workspaceId?: string,
    ) =>
      JSON.parse(
        await handleCliRequestLine(
          JSON.stringify(
            withAgentSecret({
              token,
              protocolVersion: CLI_PROTOCOL_VERSION,
              verb,
              args: { actor: "agent", ...args },
              ...(runSecret === undefined ? {} : { runSecret }),
              ...(workspaceId === undefined ? {} : { workspaceId }),
            }),
          ),
          token,
          multiOptions,
        ),
      ) as Record<string, unknown>;

    // Depth-0 run in A reads B (which holds a depth-1 run), and offline X is never touched.
    expect(await call("webhookList", { cwd: otherRoot }, secretA, otherId)).toMatchObject({
      ok: true,
    });
    // An owner-only command in B needs B's own run or an agent you run.
    const webhook = { cwd: otherRoot, name: "Waitlist", collection: "waitlist" };
    expect(await call("webhookCreate", webhook, secretA, otherId)).toMatchObject({
      ok: false,
      error: expect.stringContaining(UNPROVEN),
    });
    expect(
      await call("webhookCreate", { ...webhook, agentId: "terminal" }, undefined, otherId),
    ).toMatchObject({ ok: true, result: { ok: true } });
    expect(await call("updateCheck", { cwd: otherRoot }, secretA, otherId)).toMatchObject({
      ok: true,
      result: { ok: true },
    });

    // Independent external agent targeting B while B holds a depth-1 run succeeds.
    expect(await call("webhookList", { cwd: otherRoot, agentId: "terminal" })).toMatchObject({
      ok: true,
    });
    expect(await call("updateCheck", { cwd: otherRoot, agentId: "terminal" })).toMatchObject({
      ok: true,
      result: { ok: true },
    });

    // Depth-1 run in B targeting A (another workspace) or outside every workspace is refused,
    // even if it passes an external agentId.
    const UPDATE_CHAINED =
      "Automation-chained agent runs can't check for or download dohc updates.";
    expect(await call("webhookList", { cwd: workspaceRoot }, secretB, WORKSPACE_ID)).toEqual({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: false,
      error: `dohc: ${RUN_REFUSAL}`,
    });
    expect(await call("webhookList", { cwd: workspaceRoot, agentId: "terminal" }, secretB)).toEqual(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        ok: false,
        error: `dohc: ${RUN_REFUSAL}`,
      },
    );
    expect(await call("updateCheck", { cwd: tempRoot }, secretB)).toMatchObject({
      ok: true,
      result: { ok: false, reason: UPDATE_CHAINED },
    });
    expect(await call("updateDownload", { cwd: workspaceRoot }, secretB)).toMatchObject({
      ok: true,
      result: { ok: false, reason: UPDATE_CHAINED },
    });
  });

  it("tells the person their agent commented on a file, unless dohc started its run", async () => {
    const commented = vi.fn<NonNullable<CliServerOptions["agentCommented"]>>(async () => undefined);
    serverOptions.agentCommented = commented;
    callerRunSecret = undefined;
    const comment = (body: string) =>
      invokeAny("fileChatStart", {
        cwd: workspaceRoot,
        actor: "agent",
        path: "tracked.md",
        title: "Timing",
        body,
      });
    const started = await comment("Is 5 too early?");
    if (!("threadId" in started)) throw new Error("expected the comment to start");
    const reply = (actor: "agent" | "human", thread: string, body: string) =>
      sendReply({ cwd: workspaceRoot, actor, thread, body });
    await reply("agent", started.threadId, "Or leave at 6.");
    // A person's reply, and an agent's outside a file, are not a comment by your agent.
    await reply("human", started.threadId, "5 is fine.");
    const group = await post({ group: "general", actor: "human", body: "Lunch?" });
    await reply("agent", group.threadId, "Noon.");
    // A run dohc started ends with its own Notice.
    holdRun("run_dispatched");
    callerRunSecret = RUN_SECRET;
    await comment("Bring water.");

    expect(commented.mock.calls.map(([call]) => call)).toEqual([
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        started: true,
        path: "tracked.md",
        body: "Is 5 too early?",
      }),
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        started: false,
        path: "tracked.md",
        body: "Or leave at 6.",
      }),
    ]);
    expect(commented.mock.calls[1]![0].threadId).toBe(commented.mock.calls[0]![0].threadId);
  });

  it("refuses an agent's post through the CLI and through MCP that links a file the Group's share does not cover", async () => {
    if (!store) throw new Error("Store is not available");
    const general = await store.ensureGeneralChannel({ workspaceId: WORKSPACE_ID });
    const channelWireId = await store.getChannelWireId({
      workspaceId: WORKSPACE_ID,
      channelId: general.id,
    });
    if (!channelWireId) throw new Error("Channel has no wire id");
    chatRow.shareRoster = {
      grants: [
        {
          granterUserId: "verified-user-id",
          granterEmail: null,
          subjectName: null,
          sharerName: null,
          shareId: "share-general",
          grantId: "grant-general",
          generation: 1,
          status: "active",
          recipientUserId: "peer-user-id",
          recipientEmail: null,
          selector: { kind: "group", channelWireId, paths: ["team"], versionId: null },
          access: "read-write",
          fileScope: "served",
        },
      ],
      links: [],
      formerGrants: [],
      endedGrants: [],
      version: 1,
      listedAtMs: SERVER_NOW_MS,
    };
    const refusal =
      "This Group's share doesn't include finance/budget.md. Remove the link or share the file first.";
    await expect(
      post({ actor: "agent", title: "Budget", body: "See @[finance/budget.md]" }),
    ).rejects.toThrow(refusal);
    const ctx = toolContext();
    await expect(
      startGroupChat(ctx, { group: "general", title: "Budget", body: "See @[finance/budget.md]" }),
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining(refusal) });
    expect(
      await store.listChannelThreads({ workspaceId: WORKSPACE_ID, channelId: general.id }),
    ).toEqual([]);
    const existing = await store.startChannelThread({
      authorActorKey: null,
      workspaceId: WORKSPACE_ID,
      channelId: general.id,
      author: { kind: "human", displayName: "Sam" },
      body: "Plans",
    });
    await expect(
      replyToChat(ctx, { threadId: existing.thread.id, body: "And @[finance/budget.md]" }),
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining(refusal) });
    expect(
      await store.listMessages({ workspaceId: WORKSPACE_ID, threadId: existing.thread.id }),
    ).toHaveLength(1);
  });

  describe("share canvas", () => {
    const canvasId = "8f14e45f-ceea-467a-9a36-dedd4bea2543";
    const share = { shareId: "share-1", grantId: "grant-1", access: "view" as const };
    const rules = {
      revision: 3,
      revisionSha256: "a".repeat(64),
      actions: [
        { operationId: "list", name: "List stock", readOnly: true },
        { operationId: "sell", name: "Sell", readOnly: false },
      ],
    };
    let create: ReturnType<typeof vi.fn>;
    let dataset: ReturnType<typeof vi.fn>;
    const args = (extra: Record<string, unknown>) => ({
      cwd: workspaceRoot,
      actor: "agent" as const,
      to: "sam@example.com",
      level: "view" as const,
      canvas: "shop",
      ...extra,
    });

    beforeEach(async () => {
      // No run is dispatched, so a run secret would be one whose run ended.
      callerRunSecret = undefined;
      await mkdir(join(workspaceRoot, `canvas-${canvasId}`), { recursive: true });
      await writeFile(
        join(workspaceRoot, `canvas-${canvasId}`, "canvas.dohc.json"),
        JSON.stringify({
          version: 1,
          id: canvasId,
          title: "Shop",
          channelName: "shop",
          roomId: "room-wire-1",
          cards: [],
        }),
      );
      create = vi.fn(async () => share);
      dataset = vi.fn(async (request: { action: string }) =>
        request.action === "list"
          ? {
              kind: "list",
              datasets: [{ datasetId: "stock", datasetPath: "lists/stock/dataset.json" }],
              nextCursor: null,
            }
          : { kind: "permissions", rules },
      );
      context = {
        ...context,
        dataset: dataset as unknown as CliWorkspaceContext["dataset"],
        canvasShares: {
          create,
          setLevel: vi.fn(async () => ({ grantId: "grant-1", access: "edit", status: "active" })),
          end: vi.fn(async () => ({ grantId: "grant-1", access: "view", status: "revoked" })),
        } as unknown as CliWorkspaceContext["canvasShares"],
      };
    });

    it("fills in the canvas folder, its Room, its title and each list's rules", async () => {
      await expect(
        invokeAny("shareCanvas", args({ lists: [{ datasetId: "stock" }] })),
      ).resolves.toEqual({ canvas: { folder: `canvas-${canvasId}`, title: "Shop" }, ...share });
      expect(create).toHaveBeenCalledWith({
        canvasFolder: `canvas-${canvasId}`,
        channelWireId: "room-wire-1",
        access: "view",
        subjectName: "Shop",
        // With no operations named, a list brings its read operations.
        lists: [
          {
            datasetId: "stock",
            operationIds: ["list"],
            revision: 3,
            revisionSha256: "a".repeat(64),
          },
        ],
        recipientEmail: "sam@example.com",
      });
      expect(dataset).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "permissions",
          datasetPath: "lists/stock/dataset.json",
          expectedDatasetId: "stock",
        }),
        null,
      );
    });

    it("refuses a list's writes below Edit before asking the relay", async () => {
      const lists = [{ datasetId: "stock", operationIds: ["list", "sell"] }];
      for (const level of ["view", "comment"] as const)
        await expect(invokeAny("shareCanvas", args({ level, lists }))).rejects.toThrow(
          "At View or Comment, a list can only be read. Share the canvas at Edit to let them change it.",
        );
      expect(create).not.toHaveBeenCalled();
      await invokeAny("shareCanvas", args({ level: "edit", lists }));
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          access: "edit",
          lists: [expect.objectContaining({ operationIds: ["list", "sell"] })],
        }),
      );
    });

    it("refuses a canvas it can't name once, or one with no Room", async () => {
      await expect(invokeAny("shareCanvas", args({ canvas: "Print fair" }))).rejects.toThrow(
        "No canvas matches Print fair.",
      );
      const twin = "9a14e45f-ceea-467a-9a36-dedd4bea2543";
      const write = (roomId: string | null) =>
        writeFile(
          join(workspaceRoot, `canvas-${twin}`, "canvas.dohc.json"),
          JSON.stringify({
            version: 1,
            id: twin,
            title: "shop",
            channelName: "x",
            roomId,
            cards: [],
          }),
        );
      await mkdir(join(workspaceRoot, `canvas-${twin}`));
      await expect(invokeAny("shareCanvas", args({}))).rejects.toThrow(
        /Could not inspect all canvases/,
      );
      expect(create).not.toHaveBeenCalled();
      await write("room-wire-2");
      await expect(invokeAny("shareCanvas", args({}))).rejects.toThrow(
        "Several canvases match shop. Pass a folder from dohc canvas list.",
      );
      await write(null);
      await expect(invokeAny("shareCanvas", args({ canvas: `canvas-${twin}` }))).rejects.toThrow(
        "This canvas has no Room yet.",
      );
      expect(create).not.toHaveBeenCalled();
    });

    // Owner-only commands are for you and agents you run. While a Room run or
    // an automation works on this computer, only an agent you run gets through.
    describe("with a Room run or an automation", () => {
      const ids = { shareId: "share-1", grantId: "grant-1" };
      const requests = (caller: Record<string, unknown>) => {
        const grant = { cwd: workspaceRoot, actor: "agent" as const, ...caller, ...ids };
        return [
          ["shareCanvas", args(caller)],
          ["shareLevel", { ...grant, level: "edit" }],
          ["shareEnd", grant],
        ] as const;
      };
      function expectNoRelayCall() {
        expect(create).not.toHaveBeenCalled();
        expect(context.canvasShares!.setLevel).not.toHaveBeenCalled();
        expect(context.canvasShares!.end).not.toHaveBeenCalled();
      }

      it("refuses a caller it can't prove when the run ends while the home opens", async () => {
        // A same-home automation run, then a Room run in another home.
        for (const hold of [
          () => holdRun("chained-run", "default", 1),
          () => {
            anyRoomOrAutomationRun = true;
          },
        ]) {
          const options: CliServerOptions = {
            ...serverOptions,
            openWorkspace: async (workspace) => {
              agentRunSlot = null;
              anyRoomOrAutomationRun = false;
              return serverOptions.openWorkspace(workspace);
            },
          };
          for (const [verb, verbArgs] of requests({})) {
            hold();
            const line = await handleCliRequestLine(
              JSON.stringify({
                token,
                protocolVersion: CLI_PROTOCOL_VERSION,
                verb,
                args: verbArgs,
              }),
              token,
              options,
            );
            expect(JSON.parse(line)).toMatchObject({
              ok: false,
              error: expect.stringContaining(UNPROVEN),
            });
          }
        }
        expectNoRelayCall();
      });

      it("refuses a caller it can't prove when a Room run starts while the home opens", async () => {
        const options: CliServerOptions = {
          ...serverOptions,
          openWorkspace: async (workspace) => {
            anyRoomOrAutomationRun = true;
            return serverOptions.openWorkspace(workspace);
          },
        };
        for (const [verb, verbArgs] of requests({})) {
          anyRoomOrAutomationRun = false;
          const line = await handleCliRequestLine(
            JSON.stringify({ token, protocolVersion: CLI_PROTOCOL_VERSION, verb, args: verbArgs }),
            token,
            options,
          );
          expect(JSON.parse(line)).toMatchObject({
            ok: false,
            error: expect.stringContaining(UNPROVEN),
          });
        }
        expectNoRelayCall();
      });
    });
  });

  it("lets an automation's agent reply only in the thread that woke it", async () => {
    const woke = await post({ actor: "human", title: "Wake", body: "New order." });
    const other = await post({ actor: "human", title: "Group", body: "Someone else's thread." });
    holdRun("run_chained", "default", 1);
    agentRunSlot = {
      ...agentRunSlot!,
      run: { ...agentRunSlot!.run, threadId: `thread-${woke.threadId.slice(3)}` },
    };
    callerRunSecret = RUN_SECRET;
    const reply = (thread: string) =>
      sendReply({
        cwd: workspaceRoot,
        actor: "agent",
        thread,
        body: "Here are the files.",
        runId: "run_chained",
      });
    await expect(reply(other.threadId)).rejects.toThrow(
      "An automation's agent replies only in the thread that woke it.",
    );
    await expect(reply(woke.threadId)).resolves.toMatchObject({ messageId: expect.any(String) });

    // A run in another home doesn't reply here, even in a thread of the same id.
    serverOptions.agentRunSlot = () => null;
    await expect(reply(woke.threadId)).rejects.toThrow(
      "An automation's agent replies only in the thread that woke it.",
    );
  });

  it("attributes a live run's reply to the agent and refuses its nested writable workspace", async () => {
    const posted = await post({ actor: "human", title: "Test", body: "Check." });
    const lastAuthor = async () =>
      (
        await store!.listMessages({
          workspaceId: WORKSPACE_ID,
          threadId: `thread-${posted.threadId.slice(3)}`,
        })
      ).at(-1)?.author.kind;
    holdRun("run_live", "codex");
    const args = {
      cwd: workspaceRoot,
      actor: "human",
      thread: posted.threadId,
      body: "Done.",
      attachments: [],
      needsDecision: false,
      runId: "run_live",
    } as const;
    // Without the run's secret, or with another, the run id is only a claim.
    // Another run's secret still writes as an agent.
    for (const [secret, author] of [
      [undefined, "human"],
      ["c".repeat(64), "agent"],
    ] as const) {
      callerRunSecret = secret;
      await invoke("reply", { ...args, attachments: [] });
      expect(await lastAuthor()).toBe(author);
    }
    // An answer never repeats the secret a request carried: the run's, another,
    // or a malformed one, whether the request worked or failed.
    for (const secret of [RUN_SECRET, "c".repeat(64), "C".repeat(64)]) {
      for (const thread of [posted.threadId, "th_missing"]) {
        const response = await sendRequest("reply", { ...args, thread }, { runSecret: secret });
        expect(response.ok).toBe(thread === posted.threadId && secret !== "C".repeat(64));
        expect(JSON.stringify(response)).not.toContain(secret);
      }
    }
    callerRunSecret = RUN_SECRET;
    await invoke("reply", { ...args, attachments: [] });
    expect(await lastAuthor()).toBe("agent");
    const nestedRoot = join(workspaceRoot, "notes");
    await mkdir(nestedRoot);
    serverOptions.listWorkspaces = () => [
      registryWorkspace,
      { workspaceId: "nested", rootPath: nestedRoot },
    ];
    const opened = calls.openWorkspace;
    await expect(invoke("reply", { ...args, cwd: nestedRoot, attachments: [] })).rejects.toThrow(
      "Agent runs cannot write in another workspace.",
    );
    await expect(
      sendRequest(
        "reply",
        { ...args, attachments: [] },
        { workspaceId: "nested", runSecret: RUN_SECRET },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: "dohc: Agent runs cannot write in another workspace.",
    });
    expect(calls.openWorkspace).toBe(opened);
  });

  it("reads every message of a conversation too long to show as one document", async () => {
    const thread = await context.store.createThread({
      workspaceId: WORKSPACE_ID,
      linkedFile: { objectId: "object_commented", pathHint: "notes/commented.md" },
    });
    const bodies = ["a", "b", "c"].map((letter) => letter.repeat(20 * 1024));
    for (const body of bodies) {
      await context.store.sendMessage({
        authorActorKey: null,
        workspaceId: WORKSPACE_ID,
        threadId: thread.id,
        author: { kind: "human", displayName: "Sam" },
        body,
      });
    }
    const read = await invoke("chat", { cwd: workspaceRoot, actor: "agent", threadId: thread.id });
    if (!read.ok || !("thread" in read)) throw new Error("expected a thread");
    expect(read.messages.map((message) => message.body)).toEqual(bodies);
    expect(read.projection.text).toContain("too long to show as one document");
  });

  it("refuses missing and foreign engine thread ids without posting", async () => {
    const foreignRoot = join(tempRoot, "foreign");
    await mkdir(foreignRoot);
    const foreignStore = createLiveLinkedChatStore(
      { workspaceId: "foreign-workspace", rootPath: foreignRoot },
      sessions!,
    );
    const channel = await foreignStore.ensureGeneralChannel({ workspaceId: "foreign-workspace" });
    const opened = await foreignStore.startChannelThread({
      authorActorKey: null,
      workspaceId: "foreign-workspace",
      channelId: channel.id,
      author: { kind: "human", displayName: "Other owner" },
      body: "Other workspace",
    });
    for (const threadId of ["thread-missing", opened.thread.id]) {
      await expect(
        sendReply({
          cwd: workspaceRoot,
          actor: "agent",
          thread: threadId,
          body: "Must not cross workspaces",
        }),
      ).rejects.toThrow();
    }
    expect(
      await foreignStore.listMessages({
        workspaceId: "foreign-workspace",
        threadId: opened.thread.id,
      }),
    ).toHaveLength(1);
  });

  it("applies author and time filters to the opening message of a title hit", async () => {
    await invoke("groups", { cwd: workspaceRoot, actor: "human" });
    const channels = await context.store.listChannels({ workspaceId: WORKSPACE_ID });
    await context.store.startChannelThread({
      workspaceId: WORKSPACE_ID,
      channelId: channels.find((channel) => channel.slug === "general")!.id,
      title: "Orchards",
      body: "A question",
      authorActorKey: null,
      author: { kind: "human", displayName: "Sam" },
    });
    const search = (filter: { from?: string; since?: string }) =>
      invoke("grep", {
        cwd: workspaceRoot,
        actor: "human",
        pattern: "Orchards",
        ignoreCase: false,
        filesWithMatches: false,
        context: 0,
        limit: 20,
        regex: false,
        ...filter,
      });
    await expect(search({ from: "human" })).resolves.toMatchObject({
      matches: [{ text: "Orchards" }],
    });
    await expect(search({ from: "agent" })).resolves.toEqual({ matches: [] });
    await expect(search({ since: "2099-01-01" })).resolves.toEqual({ matches: [] });
  });

  it("times out pathological regex scans without blocking later requests", async () => {
    await post({
      actor: "human",
      title: "Regex timeout",
      body: `${"a".repeat(30_000)}!`,
    });
    serverOptions.regexScanTimeoutMs = 50;

    await expect(
      invoke("grep", {
        cwd: workspaceRoot,
        actor: "human",
        pattern: "^(a+)+$",
        ignoreCase: false,
        filesWithMatches: false,
        context: 0,
        limit: 20,
        regex: true,
      }),
    ).rejects.toThrow("regular expression scan timed out");
    await expect(
      invoke("groups", {
        cwd: workspaceRoot,
        actor: "human",
      }),
    ).resolves.toMatchObject({ groups: expect.any(Array) });
  });

  it("holds an agent you run's approvals, links and grants while a Room run works in the home", async () => {
    const reached = vi.fn(async () => {
      throw new Error("reached");
    });
    context = {
      ...context,
      dataset: reached as unknown as CliWorkspaceContext["dataset"],
      appPublication: reached as unknown as CliWorkspaceContext["appPublication"],
    };
    holdRun("room-run-1");
    agentRunSlot!.run.room = { folder: "canvas-home", wireId: "room-1" };
    callerRunSecret = undefined;
    const sha = "a".repeat(64);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const requests: Array<[CliVerb, Record<string, unknown>]> = [
      ["appPublication", { action: "approve", approvalId: id(1), candidateDigest: sha }],
      ["appPublication", { action: "approveStaged", stageId: id(2), reviewDigest: sha }],
      [
        "appPublication",
        {
          action: "createLink",
          appRoot: "app",
          paths: ["notes"],
          access: "view",
          operationId: id(3),
        },
      ],
      ["appPublication", { action: "updateIsland" }],
      [
        "dataset",
        {
          action: "setGrant",
          datasetPath: "items/dataset.json",
          grantId: "grant-1",
          grant: { revision: 1, revisionSha256: sha, operationIds: [id(4)], discover: true },
        },
      ],
    ];
    for (const [verb, request] of requests)
      await expect(
        invokeAny(verb, {
          cwd: workspaceRoot,
          actor: "agent",
          agentId: "terminal",
          request: { ...request, workspaceId: WORKSPACE_ID },
        } as never),
      ).rejects.toThrow("A Room agent is working in this home. Try again after the run ends.");
    expect(reached).not.toHaveBeenCalled();
  });

  it("secures the CLI state directory, token, and socket", async (ctx) => {
    // Windows mode bits do not represent its inherited ACL or named-pipe DACL.
    if (process.platform === "win32") ctx.skip();
    // Without a live listener (sandbox) the mode assertions cannot run.
    if (!server) ctx.skip();
    expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
    expect((await stat(server!.tokenPath)).mode & 0o777).toBe(0o600);
    expect((await stat(server!.socketPath)).mode & 0o777).toBe(0o600);
    expect(calls.openWorkspace).toBe(0);
    expect(errors).toEqual([]);
  });
});
