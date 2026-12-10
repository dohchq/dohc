import { parseAccessRule } from "@dohc/security-contract/access-rules";
import { DiscussionActivityHub } from "./discussionActivity";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { serveFetchHandler } from "@dohc/service-http";
import {
  UnauthorizedError,
  type ResolveAccountSession,
  type ResolveActor,
} from "@dohc/workspace-auth/session";
import {
  ChatsLiveAdapter,
  VersionedLiveAdapter,
  type JsonValue,
} from "@dohc/workspace-engine-client";
import { createEngineClient } from "@dohc/workspace-engine-client/daemon";
import {
  cliThreadId,
  listFileChats,
  listGroups,
  listGroupsWithThreads,
  listGroupThreads,
  readChat,
  readThreadDispatchState,
  showChat,
  type ChatsHost,
} from "@dohc/workspace-operations/chats";
import { requireEngineBinaryOrSkip } from "../../../apps/desktop/src/testing/engineBinary";
import {
  createChatWakeClient,
  type ChatWakeClient,
} from "../../../apps/desktop/src/chatWakes/chatWakeClient";
import {
  chatWakeThreadVisibility,
  createChatWakeConsumer,
  type ChatWakeConsumer,
  type ChatWakeWorkspace,
} from "../../../apps/desktop/src/chatWakes/chatWakeConsumer";
import {
  createChatWakeIntents,
  type ChatWakeIntents,
} from "../../../apps/desktop/src/chatWakes/chatWakeIntents";
import { deferred } from "../../../apps/desktop/src/testing/deferred";
import { findChatMessage } from "@dohc/automation-executor/automation-chat";
import { phoneWriteIds } from "./accountChatWrites";
import { replicaChatStore } from "./automationChatWrites";
import {
  AUTOMATION_REPLICA_BEARER_PREFIX,
  authorizeAutomationReplication,
  deriveAutomationReplicaBearer,
} from "./automationReplicaCredential";
import type { AutomationReplica } from "./automationReplicas";
import { createSyncRelayHandler } from "./server";
import { streamsRequestBody } from "./relayRoutes";
import { startServerCopies, type ServerCopies } from "./serverCopies";
import { createServiceHostReplication } from "./serviceHostReplication";
import {
  ServiceOrdinaryReplication,
  type ServiceOrdinaryReplicationConfig,
} from "./serviceOrdinaryReplication";
import type { StorageContext } from "./storage/context";
import { closeTestStorages, tempRoot, testStorage } from "./testing";

const engine = requireEngineBinaryOrSkip();
const WORKSPACE = "workspace-trip";
const DEADLINE_MS = 30_000;
// This server's public origin, which issues the account's actor key.
const RELAY_ORIGIN = "https://relay.example.test";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  await closeTestStorages();
});

const testActor: ResolveActor = (request, workspaceId) => {
  const match = /^Bearer test:([A-Za-z0-9_.:-]+)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return { userId: match[1]!, workspaceId };
};
const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^Bearer session:([\w-]+)$/u.exec(request.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: "phone",
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "phone",
  };
};

async function computer(input: {
  root: string;
  relayUrl: string;
  bearerToken: string;
  identity: ServiceOrdinaryReplicationConfig["identity"];
}) {
  await mkdir(input.root, { recursive: true });
  const client = await createEngineClient({
    command: engine.require(),
    authToken: randomBytes(32).toString("base64url"),
    protocolVersion: 2,
    capabilities: ["blobs"],
    connectTimeoutMs: DEADLINE_MS,
  });
  let requestId = 0;
  const nextRequestId = () => ++requestId;
  const request = async (
    method: string,
    params: { [key: string]: JsonValue },
    workspace?: string,
  ) =>
    (
      await client.sendRequest({
        id: nextRequestId(),
        method,
        params,
        ...(workspace ? { workspace } : {}),
        deadlineMs: DEADLINE_MS,
      })
    ).result as { [key: string]: JsonValue };
  const opened = await request("workspace.open", {
    rootDir: input.root,
    workspaceId: WORKSPACE,
    captureMode: "none",
    reconcileCollections: true,
    relay: {
      baseUrl: input.relayUrl,
      bearerToken: input.bearerToken,
      allowInsecureLoopbackForTests: true,
    },
  });
  const workspace = opened.workspace as string;
  await request("versions.ensureMain", { workspaceId: WORKSPACE }, workspace);
  const lifetime = new AbortController();
  const replication = new ServiceOrdinaryReplication(
    {
      client,
      workspace,
      workspaceId: WORKSPACE,
      nextRequestId,
      deadlineMs: DEADLINE_MS,
      signal: lifetime.signal,
      assertCurrent: () => undefined,
    },
    {
      relay: { baseUrl: "https://relay.example.test", bearerToken: input.bearerToken },
      identity: input.identity,
      maxPagesPerPull: 8,
    },
  );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    await request("workspace.close", {}, workspace).catch(() => undefined);
    client.close();
    await client.waitForExit();
  };
  cleanup.push(close);
  return {
    client,
    workspace,
    lifetime: lifetime.signal,
    request,
    nextRequestId,
    async push(): Promise<number> {
      let pushed = 0;
      for (let more = true; more;) {
        const page = await replication.push();
        pushed += page.pushed;
        more = page.hasMore;
      }
      return pushed;
    },
    async sync(): Promise<void> {
      await this.push();
      for (let more = true; more;) more = (await replication.pull()).hasMore;
    },
  };
}

function engineChats(client: AutomationReplica["client"], workspace: string): ChatsHost {
  const files = new VersionedLiveAdapter(client, workspace, { workspaceId: WORKSPACE });
  const resolved = async (target: { path: string } | { objectId: string }) =>
    (await files.resolveFiles({ workspaceId: WORKSPACE, targets: [target] })).results[0];
  return {
    workspaceId: WORKSPACE,
    store: replicaChatStore({ client, workspace, workspaceId: WORKSPACE }),
    fileObjectId: async (path) => {
      const found = await resolved({ path });
      return found?.status === "found" ? found.objectId : null;
    },
    filePath: async (objectId) => {
      const found = await resolved({ objectId });
      return found?.status === "found" ? found.path : null;
    },
    dispatch: (threadId) =>
      readThreadDispatchState(
        new ChatsLiveAdapter(client, workspace, { workspaceId: WORKSPACE }),
        WORKSPACE,
        threadId,
      ),
    writable: false,
    provisioned: () => undefined,
    errorDetail: "full",
  };
}

// Where a person last read, and the wire IDs a computer gives its Groups, are each engine's own.
const shared = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, field: unknown) =>
      ["unread", "unreadCount", "lastReadSequence", "readPosition", "channelWireId"].includes(key)
        ? undefined
        : field,
    ),
  );

async function relayAndOwner(lookupUserDisplayName?: (userId: string) => string | null) {
  const root = await tempRoot("account-operations-e2e");
  const storage = await testStorage();
  const key = new Uint8Array(32).fill(7),
    namespace = "account-operations-e2e";
  let copies: ServerCopies | undefined;
  const relay = createSyncRelayHandler({
    storage,
    resolveActor: testActor,
    resolveAccountSession,
    resolvePhoneCapableAccountSession: resolveAccountSession,
    serverCopies: () => copies,
    relayPublicOrigin: RELAY_ORIGIN,
    ...(lookupUserDisplayName ? { lookupUserDisplayName } : {}),
  });
  const replicas = createServiceHostReplication({
    activity: new DiscussionActivityHub(),
    storage,
    prefix: AUTOMATION_REPLICA_BEARER_PREFIX,
    authorize: (credential) =>
      authorizeAutomationReplication(storage, { key, namespace, ...credential }),
  });
  const http = serveFetchHandler({
    handler: (request) =>
      request.headers.get("authorization")?.startsWith(`Bearer ${AUTOMATION_REPLICA_BEARER_PREFIX}`)
        ? replicas(request)
        : relay(request),
    streamBody: streamsRequestBody,
    maxBodyBytes: () => 21 * 1024 * 1024,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const relayUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const owner = await computer({
    root: join(root, "owner"),
    relayUrl,
    bearerToken: "test:owner",
    identity: { kind: "claim" },
  });

  // The copy's syncs, one after another, as the server runs them.
  let lane: Promise<void> = Promise.resolve();
  const openCopy = async () => {
    const row = storage.joinAutomationWorkspace({
      workspaceId: WORKSPACE,
      nowMs: Date.now(),
      reasons: ["account"],
    });
    if (row === null) throw new Error("The relay did not let the server join the workspace.");
    const copy = await computer({
      root: join(root, "server", "workspace"),
      relayUrl,
      bearerToken: deriveAutomationReplicaBearer(row, { key, namespace }),
      identity: {
        kind: "join",
        replicationEpoch: row.replicationEpoch,
        streamIdentity: row.streamIdentity,
      },
    });
    // The copy reads by its owner's account, as the server opens it.
    await copy.request(
      "chats.readState.seedAccount",
      { accountUserId: "owner", seedLocal: false },
      copy.workspace,
    );
    const sync = () => {
      const run = lane.then(() => copy.sync());
      lane = run.catch(() => undefined);
      return run;
    };
    const replica: AutomationReplica = {
      workspaceId: WORKSPACE,
      ownerUserId: "owner",
      incarnation: row.incarnation,
      reasons: row.reasons,
      startedAtMs: row.startedAtMs,
      pulledHead: 0,
      root: join(root, "server", "workspace"),
      metadataDir: join(root, "server", "metadata"),
      client: copy.client,
      workspace: copy.workspace,
      signal: copy.lifetime,
      nextRequestId: copy.nextRequestId,
      withRecordWork: (work) => work(),
      busy: () => false,
      sync,
      step: async () => {
        await sync();
        return true;
      },
    };
    const started = await startServerCopies({
      storage,
      root: join(root, "server"),
      engineExecutable: engine.require(),
      relayOrigin: RELAY_ORIGIN,
      key,
      namespace,
      startReplicas: async () => ({
        unavailable: false,
        replica: (id) => (id === WORKSPACE ? replica : undefined),
        reconcile: () => undefined,
        deleteWorkspaces: async () => undefined,
        failedSyncs: () => new Map(),
        settled: async () => undefined,
        close: async () => undefined,
      }),
    });
    copies = started;
    cleanup.push(() => started.close());
    return copy;
  };

  const route = async (operation: string, args: Record<string, JsonValue> = {}) => {
    const response = await relay(
      new Request(`${relayUrl}/sync/${WORKSPACE}/ops/${operation}`, {
        method: "POST",
        headers: { authorization: "Bearer session:owner", "content-type": "application/json" },
        body: JSON.stringify(args),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { result: unknown }).result;
  };
  const same = async (operation: string, args: Record<string, JsonValue>, expected: unknown) =>
    expect(shared(await route(operation, args)), operation).toEqual(shared(expected));
  /** Waits for every sync the copy started, as a step a read mark leaves running. */
  const copySettled = () => lane;
  return { storage, relay, relayUrl, owner, openCopy, route, same, copySettled };
}

it.skipIf(engine.missing)(
  "answers the phone's reads from the server's copy as the owner's computer reads them, and a page read sends nothing",
  async () => {
    const {
      storage,
      relay,
      relayUrl,
      owner,
      openCopy,
      route: read,
      same,
      copySettled,
    } = await relayAndOwner();

    // The owner's computer reads by the owner's account, as a signed-in desktop does. It writes a page, a Group with a
    // post and an agent's reply, and a chat on the page, and syncs.
    await owner.request(
      "chats.readState.seedAccount",
      { accountUserId: "owner", seedLocal: true },
      owner.workspace,
    );
    const main = await owner.request("versions.ensureMain", {}, owner.workspace);
    await owner.request(
      "versionedText.write",
      {
        versionId: main.id as string,
        path: "docs/plan.md",
        text: "# Plan\n\nStay in Alfama.\n",
        origin: "api",
        publish: true,
        createOnly: true,
      },
      owner.workspace,
    );
    const chats = new ChatsLiveAdapter(owner.client, owner.workspace, { workspaceId: WORKSPACE });
    const author = { kind: "human" as const, displayName: "Owner" };
    const planning = await chats.createChannel({ workspaceId: WORKSPACE, name: "Planning" });
    const post = await chats.startChannelThread({
      workspaceId: WORKSPACE,
      channelId: planning.channelId,
      author,
      authorUserId: "owner",
      authorActorKey: null,
      body: "Where do we stay?",
    });
    const reply = await chats.sendMessage({
      workspaceId: WORKSPACE,
      threadId: post.thread.id,
      author: { kind: "agent", displayName: "Nova" },
      authorOwnerDisplayName: "Owner",
      authorUserId: "owner",
      authorActorKey: null,
      body: "Alfama has rooms.",
    });
    const ownerChats = engineChats(owner.client, owner.workspace);
    const plan = await ownerChats.fileObjectId("docs/plan.md");
    if (plan === null) throw new Error("The owner's computer does not track the page.");
    const onPage = await chats.createThread({
      workspaceId: WORKSPACE,
      title: "Plan",
      linkedFile: { objectId: plan, pathHint: "docs/plan.md" },
    });
    await chats.sendMessage({
      workspaceId: WORKSPACE,
      threadId: onPage.id,
      author,
      authorUserId: "owner",
      authorActorKey: null,
      body: "Looks good.",
    });
    await owner.sync();

    const copy = await openCopy();

    await same("groups", {}, await listGroups(ownerChats));
    await same(
      "threads",
      { group: "planning" },
      await listGroupThreads(ownerChats, { group: "planning", reader: null }),
    );
    const groups = await listGroupsWithThreads(ownerChats);
    const channels = new Map(
      (await chats.listChannels({ workspaceId: WORKSPACE })).map((channel) => [
        channel.channelId,
        {
          fileFolder: channel.kind === "dm" ? null : (channel.folderPath ?? ""),
          ...(channel.kind === "channel" ? { type: channel.type } : {}),
        },
      ]),
    );
    await same(
      "groupsFull",
      {},
      groups.ok
        ? {
            ...groups,
            groups: groups.groups.map((group) => ({
              ...group,
              ...channels.get(group.id),
            })),
          }
        : groups,
    );
    await same(
      "fileChats",
      { path: "docs/plan.md" },
      await listFileChats(ownerChats, "docs/plan.md", process.platform),
    );
    await same(
      "chat",
      { threadId: onPage.id },
      await readChat(ownerChats, { threadId: onPage.id }),
    );
    await same("chat", { group: "planning" }, await readChat(ownerChats, { group: "planning" }));
    const stream = await showChat(ownerChats, { target: "planning", peek: true });
    await same("show", { target: "planning", peek: true }, stream);
    const thread = await showChat(ownerChats, { target: cliThreadId(post.thread.id), peek: true });
    await same(
      "show",
      { target: cliThreadId(post.thread.id), peek: true },
      "stream" in thread ? thread : thread.thread,
    );
    expect(JSON.stringify(await read("groupsFull"))).toContain("Where do we stay?");
    const listed = (await read("listFiles")) as {
      ok: true;
      files: Array<{ path: string; objectId: string }>;
      folders: string[];
    };
    expect(listed.files).toContainEqual(
      expect.objectContaining({ path: "docs/plan.md", objectId: plan, contentKind: "text" }),
    );
    expect(listed.folders).toContain("docs");
    expect(await read("readText", { path: "docs/plan.md" })).toEqual({
      ok: true,
      path: "docs/plan.md",
      text: "# Plan\n\nStay in Alfama.\n",
    });

    const standing = storage.accountFeedStanding(WORKSPACE)!;
    const feed = await relay(
      new Request(`${relayUrl}/sync/${WORKSPACE}/ops/changes?since=${standing.floor}.0.0`, {
        headers: { authorization: "Bearer session:owner" },
      }),
    );
    expect(feed.status, await feed.clone().text()).toBe(200);
    expect(await feed.json()).toMatchObject({
      ok: true,
      cursor: `${standing.floor}.${standing.log}.${standing.journal}`,
      changed: {
        files: expect.arrayContaining([plan]),
        pages: expect.arrayContaining([plan]),
        chats: expect.any(Array),
      },
    });

    const db = (storage as StorageContext).db;
    const logRows = () =>
      Number(
        db
          .prepare("SELECT COUNT(*) AS n FROM sync_relay_log WHERE workspace_id = ?")
          .get(WORKSPACE)!.n,
      );
    const before = logRows();
    expect(await read("documentRead", { path: "docs/plan.md" })).toEqual({
      ok: true,
      path: "docs/plan.md",
      markdown: "# Plan\n\nStay in Alfama.\n",
      objectId: expect.any(String),
    });
    expect(await copy.push()).toBe(0);
    expect(logRows()).toBe(before);

    // Both read the owner's account marks: the owner's own post is read, the agent's reply isn't.
    const unread = (full: unknown) =>
      (full as { groups: Array<{ threads: Array<{ id: string; unreadCount: number }> }> }).groups
        .flatMap((group) => group.threads)
        .find((each) => each.id === post.thread.id)?.unreadCount;
    const readPosition = (chat: unknown) =>
      (chat as { stream: { readPosition: unknown } }).stream.readPosition;
    expect(unread(await read("groupsFull"))).toBe(1);
    expect(unread(await listGroupsWithThreads(ownerChats))).toBe(1);
    const ownerPosition = readPosition(await readChat(ownerChats, { group: "planning" }));
    expect(ownerPosition).not.toBeNull();
    expect(readPosition(await read("chat", { group: "planning" }))).toEqual(ownerPosition);

    expect(await read("markRead", { threadId: post.thread.id, messageId: reply.id })).toEqual({
      ok: true,
    });
    await copySettled();
    await owner.sync();
    expect(unread(await listGroupsWithThreads(ownerChats))).toBe(0);
    expect(
      (await listGroupThreads(ownerChats, { group: "planning", reader: null })).threads,
    ).toMatchObject([{ unread: false }]);
    expect(unread(await read("groupsFull"))).toBe(0);
  },
  120_000,
);

it.skipIf(engine.missing)(
  "saves the phone's writes through a copy that holds no file, as the relay accepts them and the owner's computer reads them",
  async () => {
    let name = "Ana";
    const { storage, owner, openCopy, route, same } = await relayAndOwner((userId) =>
      userId === "owner" ? name : null,
    );

    // The owner's computer writes Groups, DMs and chats, and no file: the copy holds only its main version.
    const chats = new ChatsLiveAdapter(owner.client, owner.workspace, { workspaceId: WORKSPACE });
    const said = {
      author: { kind: "human" as const, displayName: "Owner" },
      authorUserId: "owner",
      authorActorKey: null,
    };
    const planning = await chats.createChannel({
      workspaceId: WORKSPACE,
      name: "Planning",
      type: "posts",
    });
    const lunch = await chats.createChannel({
      workspaceId: WORKSPACE,
      name: "Lunch",
      type: "chat",
    });
    const ada = await chats.createChannel({ workspaceId: WORKSPACE, name: "Ada", kind: "dm" });
    const ben = await chats.createChannel({ workspaceId: WORKSPACE, name: "Ben", kind: "dm" });
    const running = await chats.startChannelThread({
      workspaceId: WORKSPACE,
      channelId: ben.channelId,
      lane: "chat",
      ...said,
      body: "Hi Ben",
    });
    const gone = await chats.createThread({
      workspaceId: WORKSPACE,
      title: "Gone",
      linkedFile: { objectId: "object-gone", pathHint: "docs/gone.md" },
    });
    const onGone = await chats.sendMessage({
      workspaceId: WORKSPACE,
      threadId: gone.id,
      ...said,
      body: "Where did it go?",
    });
    const keys = await chats.createThread({
      workspaceId: WORKSPACE,
      title: "Keys",
      linkedFile: { objectId: "object-keys", pathHint: ".env" },
    });
    const onKeys = await chats.sendMessage({
      workspaceId: WORKSPACE,
      threadId: keys.id,
      ...said,
      body: "Which key?",
    });
    await owner.sync();
    const copy = await openCopy();
    const ownerChats = engineChats(owner.client, owner.workspace);

    const db = (storage as StorageContext).db;
    const accepted = (kind: string, fields: Record<string, JsonValue>) =>
      db
        .prepare(
          "SELECT payload_json FROM sync_relay_log WHERE workspace_id = ? AND op_kind = ? AND relay_admission IS NULL ORDER BY relay_seq",
        )
        .all(WORKSPACE, kind)
        .map((row) => JSON.parse(String(row.payload_json)) as Record<string, unknown>)
        .filter((payload) =>
          Object.entries(fields).every(
            ([field, value]) => JSON.stringify(payload[field]) === JSON.stringify(value),
          ),
        );
    const recorded = (operationId: string) =>
      db
        .prepare(
          "SELECT stage, message_state FROM sync_relay_account_operations WHERE operation_id = ?",
        )
        .get(operationId);
    const logRows = () =>
      Number(
        db
          .prepare("SELECT COUNT(*) AS n FROM sync_relay_log WHERE workspace_id = ?")
          .get(WORKSPACE)!.n,
      );
    type Saved = { ok: true; state: "saved"; threadId: string; messageId?: string };
    const saved = async (operation: string, args: Record<string, JsonValue>): Promise<Saved> => {
      const result = await route(operation, args);
      expect(result, operation).toMatchObject({
        ok: true,
        state: "saved",
        threadId: expect.any(String),
      });
      expect(recorded(String(args.operationId)), operation).toMatchObject({ stage: "saved" });
      await owner.sync();
      return result as Saved;
    };
    const sameThread = async (threadId: string) =>
      await same("chat", { threadId }, await readChat(ownerChats, { threadId }));
    const sameStream = async (group: string) =>
      await same("chat", { group }, await readChat(ownerChats, { group }));

    const post = {
      operationId: "op-post",
      groupId: planning.channelId,
      title: "Dinner",
      body: "Where do we eat?",
    };
    const posted = await saved("post", post);
    expect(posted).toEqual({
      ok: true,
      state: "saved",
      threadId: phoneWriteIds("owner", WORKSPACE, "op-post").threadId,
      messageId: phoneWriteIds("owner", WORKSPACE, "op-post").messageId("post"),
    });
    const postThread = posted.threadId,
      postMessage = posted.messageId!;
    expect(recorded("op-post")).toMatchObject({ message_state: "published" });
    // The account's actor key, which this server's origin issues: the copy's engine keeps it with the post, and the row
    // keeps it in its command. It never travels to the relay.
    const actorKey = '{"kind":"account","issuer":"https://relay.example.test","userId":"owner"}';
    const copyChats = new ChatsLiveAdapter(copy.client, copy.workspace, { workspaceId: WORKSPACE });
    const storedKeys = async () => ({
      message: (await copyChats.getMessage({ workspaceId: WORKSPACE, messageId: postMessage }))
        .authorActorKey,
      row: (
        JSON.parse(
          String(
            db
              .prepare(
                "SELECT command_json FROM sync_relay_account_operations WHERE operation_id = 'op-post'",
              )
              .get()!.command_json,
          ),
        ) as {
          author: { actorKey: unknown };
        }
      ).author.actorKey,
    });
    expect(await storedKeys()).toEqual({ message: actorKey, row: actorKey });
    expect(accepted("chat.message.append", { messageId: postMessage })).toMatchObject([
      {
        threadId: postThread,
        authorKind: "human",
        authorDisplayName: "Ana",
        authorUserId: "owner",
        body: "Where do we eat?",
      },
    ]);
    await sameThread(postThread);
    await sameStream(planning.channelId);

    expect(
      (
        await saved("send", {
          operationId: "op-lunch",
          streamId: lunch.channelId,
          body: "Lunch at one?",
        })
      ).threadId,
    ).toBe(phoneWriteIds("owner", WORKSPACE, "op-lunch").threadId);
    await sameStream(lunch.channelId);
    expect(
      (
        await saved("send", {
          operationId: "op-ada",
          streamId: ada.channelId,
          body: "Are you coming?",
        })
      ).threadId,
    ).toBe(phoneWriteIds("owner", WORKSPACE, "op-ada").threadId);
    await sameStream(ada.channelId);
    const toBen = await saved("send", {
      operationId: "op-ben",
      streamId: ben.channelId,
      body: "On my way.",
    });
    expect(toBen.threadId).toBe(running.thread.id);
    expect(accepted("chat.message.append", { messageId: toBen.messageId! })).toMatchObject([
      { threadId: running.thread.id, body: "On my way." },
    ]);
    await sameThread(running.thread.id);
    await sameStream(ben.channelId);

    expect(
      (
        await saved("reply", {
          operationId: "op-reply",
          threadId: postThread,
          body: "The place by the river.",
        })
      ).threadId,
    ).toBe(postThread);
    const under = await saved("reply", {
      operationId: "op-parent",
      threadId: postThread,
      parentMessageId: postMessage,
      body: "Agreed.",
    });
    expect(accepted("chat.message.append", { messageId: under.messageId! })).toMatchObject([
      { parentMessageId: postMessage },
    ]);

    const question = await saved("reply", {
      operationId: "op-question",
      threadId: postThread,
      body: "Alfama or Baixa?",
      options: [" Alfama ", "Baixa "],
    });
    expect(
      accepted("chat.decision.set", { messageId: question.messageId!, state: "open" }),
    ).toMatchObject([{ options: ["Alfama", "Baixa"] }]);
    const answered = await saved("reply", {
      operationId: "op-answer",
      threadId: postThread,
      body: "Alfama, then.",
      resolves: { messageId: question.messageId!, chosenOption: " Alfama " },
    });
    expect(
      accepted("chat.decision.set", { messageId: question.messageId!, state: "resolved" }),
    ).toMatchObject([{ resolvedByMessageId: answered.messageId, chosenOption: "Alfama" }]);
    await sameThread(postThread);

    for (const state of ["added", "removed"] as const) {
      await saved("react", {
        operationId: `op-${state}`,
        messageId: postMessage,
        emoji: "👍",
        state,
      });
      expect(accepted("chat.reaction.set", { messageId: postMessage, state }), state).toMatchObject(
        [{ emoji: "👍", authorId: "owner", authorDisplayName: "Ana" }],
      );
      await sameThread(postThread);
    }

    const onFile = (await route("chat", { threadId: gone.id })) as {
      ok: boolean;
      projection: { text: string };
    };
    expect(onFile.ok).toBe(true);
    expect(onFile.projection.text).toContain("Linked file: unavailable");
    await saved("reply", { operationId: "op-gone", threadId: gone.id, body: "It moved." });
    await saved("react", {
      operationId: "op-gone-seen",
      messageId: onGone.id,
      emoji: "👀",
      state: "added",
    });
    await sameThread(gone.id);

    const hidden = { ok: false, reason: `chat thread not found: ${keys.id}`, refusal: "missing" };
    expect(await route("chat", { threadId: keys.id })).toEqual(hidden);
    expect(
      await route("reply", { operationId: "op-keys", threadId: keys.id, body: "This one." }),
    ).toEqual(hidden);
    expect(
      await route("react", {
        operationId: "op-keys-seen",
        messageId: onKeys.id,
        emoji: "👀",
        state: "added",
      }),
    ).toEqual({
      ok: false,
      reason: `dohc: no such message in this thread: ${onKeys.id}`,
      refusal: "missing",
    });
    expect(recorded("op-keys")).toBeUndefined();
    expect(recorded("op-keys-seen")).toBeUndefined();

    name = "Ana Maria";
    const before = logRows();
    expect(await route("post", post)).toEqual(posted);
    expect(await copy.push()).toBe(0);
    expect(logRows()).toBe(before);
    expect(accepted("chat.message.append", { messageId: postMessage })).toMatchObject([
      { authorDisplayName: "Ana" },
    ]);
    expect(await storedKeys()).toEqual({ message: actorKey, row: actorKey });
    expect(accepted("chat.message.append", { messageId: postMessage })[0]).not.toHaveProperty(
      "authorActorKey",
    );
  },
  120_000,
);

// The wake path from a phone message to the owner's computer, end to end. Real: the relay and its routes over a
// loopback port, the server's copy and the owner's computer as two engines, the phone route's write, the
// desktop's wake client, consumer, and intent file, and the owner engine's chats.dispatch.enqueue. Faked: the
// desktop's settings and trust (one agent, on and admitted), its workspace binding, which reads the owner's
// engine directly instead of through main's attachment authority, and the dispatch scan, which only counts.

const INSTALL = "mac";
const SCOPE = "https://relay.example.test#https://relay.example.test#owner";

/** The owner's computer as the wake consumer sees it: its engine's chats, one agent, and a sync the test runs. */
function ownerWakes(owner: Awaited<ReturnType<typeof computer>>) {
  const chats = new ChatsLiveAdapter(owner.client, owner.workspace, { workspaceId: WORKSPACE });
  const asked = { syncs: 0, dispatches: 0, sync: deferred<void>() };
  const workspace: ChatWakeWorkspace = {
    current: () => true,
    requestSync: () => {
      asked.syncs += 1;
      asked.sync.resolve();
    },
    message: (_threadId, messageId) => findChatMessage(chats, WORKSPACE, messageId),
    threadVisibility: async (threadId) => {
      try {
        return chatWakeThreadVisibility(
          (await chats.getThread({ workspaceId: WORKSPACE, threadId })).thread,
          undefined,
          process.platform,
        );
      } catch (error) {
        if (error instanceof Error && error.message === "thread-not-found") return "missing";
        throw error;
      }
    },
    decisions: (threadId) => chats.listThreadDecisions(WORKSPACE, threadId),
    agent: async (agentId) =>
      agentId === "default"
        ? { name: "Claude", enabled: true, launch: true, admitted: true }
        : null,
    recordTrigger: (trigger) => chats.recordTrigger({ workspaceId: WORKSPACE, ...trigger }),
    dispatch: () => {
      asked.dispatches += 1;
    },
    release: async () => undefined,
  };
  /** The requests the owner's engine holds for that message, which an agent run would take. */
  const triggers = async (messageId: string) =>
    (await chats.listPending(WORKSPACE))
      .filter((request) => request.triggerMessageId === messageId)
      .map(({ triggerMessageId, agentId, threadId }) => ({ triggerMessageId, agentId, threadId }));
  return { chats, workspace, asked, triggers };
}

/** A consumer for the owner's account and this install, over `client`, with backoffs that wait for stop. */
function wakeConsumer(input: {
  client: ChatWakeClient;
  intents: ChatWakeIntents;
  workspace: ChatWakeWorkspace;
  errors: unknown[];
  installId?: string;
}): ChatWakeConsumer {
  return createChatWakeConsumer({
    account: { scope: SCOPE, userId: "owner", installId: input.installId ?? INSTALL },
    isCurrent: () => true,
    client: input.client,
    intents: input.intents,
    openWorkspace: async (workspaceId) => (workspaceId === WORKSPACE ? input.workspace : null),
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    backoffMs: () => 1_000,
    nowMs: () => Date.now(),
    onError: (error) => {
      input.errors.push(error);
    },
    onStuck: (intent, reason) => {
      input.errors.push(new Error(`stuck ${reason}: ${intent.wakeId}`));
    },
  });
}

/** The relay's wake rows, as the phone reads their states. */
const wakeRows = (storage: Awaited<ReturnType<typeof relayAndOwner>>["storage"]) =>
  (storage as StorageContext).db
    .prepare(
      "SELECT message_id, target, generation, state, candidates_json FROM sync_relay_chat_wakes ORDER BY message_id, generation",
    )
    .all()
    .map((row) => ({
      ...row,
      candidates_json: JSON.parse(String(row.candidates_json)) as unknown,
    }));

/** Declares the owner's computer's one agent, then a Group to post in, and opens the server's copy. */
async function wakeWorld() {
  const world = await relayAndOwner((userId) => (userId === "owner" ? "Ana" : null));
  const { relayUrl, owner, openCopy } = world;
  const client = createChatWakeClient({ relay: { baseUrl: relayUrl, token: "session:owner" } });
  const chats = new ChatsLiveAdapter(owner.client, owner.workspace, { workspaceId: WORKSPACE });
  const planning = await chats.createChannel({
    workspaceId: WORKSPACE,
    name: "Planning",
    type: "posts",
  });
  await owner.sync();
  // The computer declares its agent, as the desktop's roster does once the workspace syncs.
  await client.replaceRunners(
    WORKSPACE,
    {
      installId: INSTALL,
      computerLabel: "Mac",
      runners: [{ agentId: "default", displayName: "Claude", enabled: true }],
    },
    AbortSignal.timeout(DEADLINE_MS),
  );
  await openCopy();
  const intents = createChatWakeIntents(join(await tempRoot("chat-wakes-e2e"), "chat-wakes.json"));
  return { ...world, client, planning, intents };
}

const CANDIDATE = {
  installId: INSTALL,
  agentId: "default",
  label: "Mac",
  matched: { handle: "claude" },
};

// What went wrong on the path. A held wake read the relay ends early on an account signal with no new wake is only
// read again after a backoff, so it isn't counted.
const failures = (errors: unknown[]) =>
  errors.filter(
    (error) =>
      !(
        error instanceof Error && error.message.startsWith("The server answered a wake read early")
      ),
  );

it.skipIf(engine.missing)(
  "wakes the owner's computer for a phone mention once its message has synced, records one trigger, and confirms it",
  async () => {
    const { storage, owner, route, client, planning, intents } = await wakeWorld();
    const local = ownerWakes(owner);
    const errors: unknown[] = [];

    // The phone posts, naming the agent. The relay freezes this computer as the wake's one candidate.
    const post = {
      operationId: "op-wake",
      groupId: planning.channelId,
      title: "Dinner",
      body: "@claude book a table",
    };
    const posted = (await route("post", post)) as {
      ok: true;
      state: "saved";
      threadId: string;
      messageId: string;
    };
    expect(posted).toMatchObject({ ok: true, state: "saved" });
    expect(wakeRows(storage)).toEqual([
      {
        message_id: posted.messageId,
        target: "mention:claude",
        generation: 1,
        state: "waiting",
        candidates_json: [CANDIDATE],
      },
    ]);

    // The owner's computer hasn't pulled the message yet: the consumer reads the wake, asks for a pull, and claims nothing.
    const consumer = wakeConsumer({ client, intents, workspace: local.workspace, errors });
    consumer.start();
    await local.asked.sync.promise;
    expect(wakeRows(storage)[0]).toMatchObject({ state: "waiting" });
    expect(await local.triggers(posted.messageId)).toEqual([]);

    // The pull brings the message. The next pass claims, records the trigger in the owner's engine, and confirms it.
    await owner.sync();
    await consumer.resume();
    expect(wakeRows(storage)[0]).toMatchObject({ state: "queued", generation: 1 });
    expect(await local.triggers(posted.messageId)).toEqual([
      { triggerMessageId: posted.messageId, agentId: "default", threadId: posted.threadId },
    ]);
    expect(local.asked.dispatches).toBe(1);
    expect(await intents.list()).toEqual([]);

    // The phone sends the same write again: the same answer, no second message, no second wake, and no second trigger.
    const appended = () =>
      Number(
        (storage as StorageContext).db
          .prepare(
            "SELECT COUNT(*) AS n FROM sync_relay_log WHERE workspace_id = ? AND op_kind = 'chat.message.append'",
          )
          .get(WORKSPACE)!.n,
      );
    const messages = appended();
    expect(await route("post", post)).toEqual(posted);
    await owner.sync();
    await consumer.resume();
    expect(appended()).toBe(messages);
    expect(wakeRows(storage)).toHaveLength(1);
    expect(await local.triggers(posted.messageId)).toHaveLength(1);
    await consumer.stop();
    expect(failures(errors)).toEqual([]);
  },
  120_000,
);

it.skipIf(engine.missing)(
  "wakes only the computer whose agent remembers for a phone mention, and waits for it without naming it",
  async () => {
    const { storage, owner, route, client, planning } = await wakeWorld();
    const local = ownerWakes(owner);
    const errors: unknown[] = [];
    await client.replaceRunners(
      WORKSPACE,
      {
        installId: "laptop",
        computerLabel: "Laptop",
        runners: [{ agentId: "default", displayName: "Claude", enabled: true, memory: true }],
      },
      AbortSignal.timeout(DEADLINE_MS),
    );

    const posted = (await route("post", {
      operationId: "op-remembers",
      groupId: planning.channelId,
      title: "Dinner",
      body: "@claude book a table",
    })) as { ok: true; threadId: string; messageId: string };
    expect(wakeRows(storage)).toMatchObject([
      {
        state: "waiting",
        candidates_json: [{ ...CANDIDATE, installId: "laptop", label: "Laptop" }],
      },
    ]);
    await owner.sync();

    expect(
      (
        await client.waitWakes(
          { installId: INSTALL, since: 0, holdMs: 0 },
          AbortSignal.timeout(DEADLINE_MS),
        )
      ).wakes,
    ).toEqual([]);
    expect(await route("chatContext", { group: planning.channelId })).toMatchObject({
      mentions: expect.arrayContaining([
        { kind: "agent", handle: "Claude", label: "Claude", computers: ["Laptop"] },
      ]),
      wakes: [
        { messageId: posted.messageId, state: "waiting", winnerLabel: null, agentName: "Claude" },
      ],
    });

    const laptop = wakeConsumer({
      client,
      intents: createChatWakeIntents(join(await tempRoot("chat-wakes-laptop"), "chat-wakes.json")),
      workspace: local.workspace,
      errors,
      installId: "laptop",
    });
    laptop.start();
    await vi.waitFor(() => expect(wakeRows(storage)[0]).toMatchObject({ state: "queued" }), {
      timeout: DEADLINE_MS,
    });
    expect(await local.triggers(posted.messageId)).toHaveLength(1);
    await laptop.stop();
    expect(failures(errors)).toEqual([]);
  },
  120_000,
);

it.skipIf(engine.missing)(
  "finishes a wake whose claim answer, then queued answer, were lost, across restarts, with one trigger",
  async () => {
    const { storage, owner, route, client, planning, intents } = await wakeWorld();
    const local = ownerWakes(owner);
    const posted = (await route("post", {
      operationId: "op-lost",
      groupId: planning.channelId,
      title: "Trip",
      body: "@claude find a train",
    })) as {
      messageId: string;
      threadId: string;
    };
    await owner.sync();

    // The relay commits each answer; the next one of the kind the test names never reaches the computer.
    const losing = { claim: false, queued: false };
    const lost = { claim: deferred<void>(), queued: deferred<void>() };
    const losingClient: ChatWakeClient = {
      ...client,
      async claimWake(wakeId, installId, signal) {
        const answer = await client.claimWake(wakeId, installId, signal);
        if (!losing.claim) return answer;
        losing.claim = false;
        lost.claim.resolve();
        throw new Error("The claim's answer was lost.");
      },
      async confirmQueued(wakeId, installId, signal) {
        const answer = await client.confirmQueued(wakeId, installId, signal);
        if (!losing.queued) return answer;
        losing.queued = false;
        lost.queued.resolve();
        throw new Error("The queued answer was lost.");
      },
    };

    // First run: the claim commits and its answer is lost. The intent says the claim may have been sent.
    losing.claim = true;
    const first = wakeConsumer({
      client: losingClient,
      intents,
      workspace: local.workspace,
      errors: [],
    });
    first.start();
    await lost.claim.promise;
    await first.stop();
    expect(wakeRows(storage)[0]).toMatchObject({ state: "claimed" });
    expect(await intents.list()).toMatchObject([{ phase: "claim-pending" }]);
    expect(await local.triggers(posted.messageId)).toEqual([]);

    // Second run, after a restart: the same claim wins again, the trigger is recorded, queued commits, and its answer is lost.
    losing.queued = true;
    const second = wakeConsumer({
      client: losingClient,
      intents,
      workspace: local.workspace,
      errors: [],
    });
    second.start();
    await lost.queued.promise;
    await second.stop();
    expect(wakeRows(storage)[0]).toMatchObject({ state: "queued" });
    expect(await intents.list()).toMatchObject([{ phase: "recorded" }]);
    expect(await local.triggers(posted.messageId)).toHaveLength(1);

    // Third run: it only confirms queued again, and clears the intent. Still one trigger and one generation.
    const errors: unknown[] = [];
    const third = wakeConsumer({
      client: losingClient,
      intents,
      workspace: local.workspace,
      errors,
    });
    third.start();
    // A resume's pass runs after the start's recovery, on the same queue.
    await third.resume();
    expect(await intents.list()).toEqual([]);
    expect(await local.triggers(posted.messageId)).toEqual([
      { triggerMessageId: posted.messageId, agentId: "default", threadId: posted.threadId },
    ]);
    expect(wakeRows(storage)).toEqual([
      {
        message_id: posted.messageId,
        target: "mention:claude",
        generation: 1,
        state: "queued",
        candidates_json: [CANDIDATE],
      },
    ]);
    await third.stop();
    expect(failures(errors)).toEqual([]);
  },
  120_000,
);

it.skipIf(engine.missing)(
  "lands a joined Member's phone Group post and reply on the owner's desktop with named provenance and redacted links",
  async () => {
    const { storage, owner, openCopy, relay, relayUrl } = await relayAndOwner((userId) =>
      userId === "ben" ? "Ben" : "Ana",
    );
    await owner.request(
      "chats.readState.seedAccount",
      { accountUserId: "owner", seedLocal: true },
      owner.workspace,
    );
    const ownerChats = new ChatsLiveAdapter(owner.client, owner.workspace, {
      workspaceId: WORKSPACE,
    });
    const main = await owner.request("versions.ensureMain", {}, owner.workspace);
    for (const [path, text] of [
      ["docs/plan.md", "# Plan\n"],
      ["private/budget.md", "# Secret\n"],
    ] as const) {
      await owner.request(
        "versionedText.write",
        {
          versionId: main.id as string,
          path,
          text,
          origin: "api",
          publish: true,
          createOnly: true,
        },
        owner.workspace,
      );
    }
    await ownerChats.createChannel({
      workspaceId: WORKSPACE,
      name: "Planning",
    });
    await owner.sync();
    expect(
      storage.inviteWorkspaceMember({
        workspaceId: WORKSPACE,
        actorUserId: "owner",
        workspaceName: "Trip",
        email: "ben@dohc.test",
        recipientUserId: "ben",
        newMemberId: () => "member-ben",
        newGrantId: () => "grant-ben",
        newShareId: () => "share-trip",
        nowMs: Date.now(),
      }),
    ).toMatchObject({ ok: true });
    expect(
      storage.changeFolderRule({
        workspaceId: WORKSPACE,
        actorUserId: "owner",
        change: {
          kind: "create",
          folder: "private",
          rule: parseAccessRule("people:\n  cara@dohc.test: edit\n")!,
        },
        nowMs: Date.now(),
      }),
    ).toMatchObject({ ok: true });
    await openCopy();

    const phoneCall = async (
      userId: string,
      operation: string,
      args: Record<string, JsonValue>,
    ) => {
      const response = await relay(
        new Request(`${relayUrl}/sync/${WORKSPACE}/ops/${operation}`, {
          method: "POST",
          headers: {
            authorization: `Bearer session:${userId}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(args),
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return ((await response.json()) as { result: Record<string, unknown> }).result;
    };

    const groupsFull = (await phoneCall("ben", "groupsFull", {})).groups as Array<{
      id: string;
      name: string;
      channelWireId: string;
      access?: string;
    }>;
    const listed = groupsFull.find((g) => g.name === "Planning")!;
    expect(listed.channelWireId).toBeTruthy();
    expect(listed.access).toBe("read-write");

    const posted = await phoneCall("ben", "post", {
      operationId: "member-e2e-post-1",
      groupId: listed.channelWireId,
      title: "Arrival",
      body: "Read @[docs/plan.md] and @[private/budget.md]",
    });
    expect(posted).toMatchObject({ ok: true, state: "saved" });
    const threadId = String(posted.threadId);
    const postMessageId = String(posted.messageId);

    const replied = await phoneCall("ben", "reply", {
      operationId: "member-e2e-reply-1",
      threadId,
      parentMessageId: postMessageId,
      body: "Landing at noon",
    });
    expect(replied).toMatchObject({ ok: true, state: "saved", threadId });

    await owner.sync();
    const ownerThread = await readChat(engineChats(owner.client, owner.workspace), { threadId });
    expect(ownerThread).toMatchObject({
      ok: true,
      thread: { id: threadId, title: "Arrival" },
      messages: [
        expect.objectContaining({
          id: postMessageId,
          authorKind: "human",
          authorDisplayName: "Ben",
          body: "Read @[docs/plan.md] and (a file not shared here)",
        }),
        expect.objectContaining({
          id: String(replied.messageId),
          parentMessageId: postMessageId,
          authorKind: "human",
          authorDisplayName: "Ben",
          body: "Landing at noon",
        }),
      ],
    });
    // The phone tells two people with one name apart by the account each message carries.
    expect(await phoneCall("owner", "chat", { threadId })).toMatchObject({
      ok: true,
      messages: [
        expect.objectContaining({ id: postMessageId, authorUserId: "ben" }),
        expect.objectContaining({ id: String(replied.messageId), authorUserId: "ben" }),
      ],
    });
    expect(await phoneCall("ben", "chat", { threadId })).toMatchObject({
      ok: true,
      messages: [
        expect.objectContaining({
          id: postMessageId,
          body: "Read @[docs/plan.md] and (a file not shared here)",
        }),
        expect.objectContaining({ id: String(replied.messageId), body: "Landing at noon" }),
      ],
    });
  },
  120_000,
);

it.skipIf(engine.missing)(
  "isolates Member workspace search against 50 hidden hits and syncs Owner and Member file comments end to end",
  async () => {
    const { storage, relay, relayUrl, owner, openCopy } = await relayAndOwner((userId) =>
      userId === "ben" ? "Ben" : "Owner",
    );
    await owner.request(
      "chats.readState.seedAccount",
      { accountUserId: "owner", seedLocal: true },
      owner.workspace,
    );
    const main = await owner.request("versions.ensureMain", {}, owner.workspace);
    const writeDoc = async (path: string, text: string) =>
      await owner.request(
        "versionedText.write",
        {
          versionId: main.id as string,
          path,
          text,
          origin: "api",
          publish: true,
          createOnly: true,
        },
        owner.workspace,
      );
    for (let i = 0; i < 50; i += 1) {
      await writeDoc(
        `private/secret-${String(i).padStart(2, "0")}.md`,
        `# Secret Quartz ${i}\n\nquartz quartz quartz CONFIDENTIAL_${i}\n`,
      );
    }
    await writeDoc("docs/plan.md", "# Lisbon Plan\n\nVisible Lisbon quartz notes here.\n");
    const ownerChats = new ChatsLiveAdapter(owner.client, owner.workspace, {
      workspaceId: WORKSPACE,
    });
    const privateChannel = await ownerChats.createChannel({
      workspaceId: WORKSPACE,
      name: "Owner DM",
      kind: "dm",
    });
    await ownerChats.startChannelThread({
      workspaceId: WORKSPACE,
      channelId: privateChannel.channelId,
      author: { kind: "human", displayName: "Owner" },
      authorUserId: "owner",
      authorActorKey: null,
      body: "Private DM quartz quartz SECRET_CHAT_SENTINEL",
    });
    await owner.sync();
    expect(
      storage.inviteWorkspaceMember({
        workspaceId: WORKSPACE,
        actorUserId: "owner",
        workspaceName: "Trip",
        email: "ben@dohc.test",
        recipientUserId: "ben",
        newMemberId: () => "member-ben",
        newGrantId: () => "grant-ben",
        newShareId: () => "share-trip",
        nowMs: Date.now(),
      }),
    ).toMatchObject({ ok: true });
    expect(
      storage.changeFolderRule({
        workspaceId: WORKSPACE,
        actorUserId: "owner",
        change: {
          kind: "create",
          folder: "private",
          rule: parseAccessRule("people:\n  cara@dohc.test: edit\n")!,
        },
        nowMs: Date.now(),
      }),
    ).toMatchObject({ ok: true });
    await openCopy();

    const phoneCall = async (
      userId: string,
      operation: string,
      args: Record<string, JsonValue>,
    ) => {
      const response = await relay(
        new Request(`${relayUrl}/sync/${WORKSPACE}/ops/${operation}`, {
          method: "POST",
          headers: {
            authorization: `Bearer session:${userId}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(args),
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return ((await response.json()) as { result: Record<string, unknown> }).result;
    };

    const waitReady = async (userId: string) =>
      await vi.waitFor(
        async () => {
          const res = await phoneCall(userId, "searchWorkspace", { query: "quartz", limit: 20 });
          expect(res.indexBuilding).toBe(false);
          return res;
        },
        { timeout: 15_000, interval: 100 },
      );

    const ownerSearch = await waitReady("owner");
    expect((ownerSearch.results as Array<{ path: string }>).length).toBeGreaterThan(0);

    const memberSearch = await waitReady("ben");
    expect(memberSearch).toMatchObject({
      ok: true,
      indexBuilding: false,
      truncated: false,
      complete: true,
      results: [expect.objectContaining({ path: "docs/plan.md" })],
    });
    const memberJson = JSON.stringify(memberSearch);
    expect(memberJson).not.toContain("private/secret");
    expect(memberJson).not.toContain("CONFIDENTIAL_");
    expect(memberJson).not.toContain("SECRET_CHAT_SENTINEL");

    const planObjectId = await engineChats(owner.client, owner.workspace).fileObjectId(
      "docs/plan.md",
    );
    expect(planObjectId).toBeTruthy();

    const ownerComment = await phoneCall("owner", "comment", {
      operationId: "owner-e2e-comment-1",
      path: "docs/plan.md",
      expectedObjectId: planObjectId!,
      body: "Owner review note",
    });
    expect(ownerComment).toMatchObject({ ok: true, state: "saved" });

    const memberComment = await phoneCall("ben", "comment", {
      operationId: "member-e2e-comment-1",
      path: "docs/plan.md",
      expectedObjectId: planObjectId!,
      body: "Ben note @[private/secret-00.md]",
    });
    expect(memberComment).toMatchObject({ ok: true, state: "saved" });
    const memberThreadId = String(memberComment.threadId);
    const memberReply = await phoneCall("ben", "reply", {
      operationId: "member-e2e-comment-reply-1",
      threadId: memberThreadId,
      parentMessageId: String(memberComment.messageId),
      body: "Ben reply",
    });
    expect(memberReply).toMatchObject({ ok: true, state: "saved", threadId: memberThreadId });

    await owner.sync();
    const ownerFileChats = await listFileChats(
      engineChats(owner.client, owner.workspace),
      "docs/plan.md",
      process.platform,
    );
    expect(ownerFileChats.ok).toBe(true);
    if (!ownerFileChats.ok) throw new Error(ownerFileChats.reason);
    expect(ownerFileChats.threads.map((t) => t.id)).toEqual(
      expect.arrayContaining([String(ownerComment.threadId), memberThreadId]),
    );
    const syncedThread = await readChat(engineChats(owner.client, owner.workspace), {
      threadId: memberThreadId,
    });
    expect(syncedThread).toMatchObject({
      ok: true,
      messages: [
        expect.objectContaining({
          id: String(memberComment.messageId),
          body: "Ben note (a file not shared here)",
        }),
        expect.objectContaining({ id: String(memberReply.messageId), body: "Ben reply" }),
      ],
    });

    // Stale expectedObjectId refused cleanly for both Owner and Member.
    expect(
      await phoneCall("owner", "comment", {
        operationId: "owner-e2e-comment-stale",
        path: "docs/plan.md",
        expectedObjectId: "object-replaced",
        body: "Stale",
      }),
    ).toEqual({ ok: false, refusal: "refused", reason: "This file changed or was replaced" });
    expect(
      await phoneCall("ben", "comment", {
        operationId: "member-e2e-comment-stale",
        path: "docs/plan.md",
        expectedObjectId: "object-replaced",
        body: "Stale",
      }),
    ).toEqual({ ok: false, refusal: "refused", reason: "This file changed or was replaced" });
  },
  120_000,
);
