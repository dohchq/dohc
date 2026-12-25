import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import type { SyncRelayHandler } from "./server";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import type { SyncRelayStorage } from "./storage";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  logOp,
  putBlob,
  request,
  resetOpSeq,
  resolveTestActor,
  testHandler,
  testStorage,
} from "./testing";

// The owner's Chats and file Comments in a browser: share-web sends the account's
// cookie with its exchange key, and names the workspace. The relay finds the person.

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "workspace-browser";
const OTHER_WORKSPACE = "workspace-other";
const GROUP = "wire-team";
const DM = "wire-dm";
const AGENT = "wire-agent";
const limits = {
  maxSessions: 8,
  retentionMs: 60_000,
  maxPendingRequests: 8,
  maxRequestBytes: 100_000,
  maxResponseBytes: 200_000,
  timeoutMs: 1000,
};

let ownerSeq = 0;
const channel = (wireId: string, name: string, kind: "channel" | "dm" | "agent" = "channel") =>
  logOp(
    "chat.channel.create",
    chatChannelCreate(wireId, {
      channelId: `chan-${wireId}`,
      name,
      slug: name,
      kind,
      ...(kind === "channel" ? { type: "both", purpose: "", folderPath: name } : {}),
    }).payload,
  );
const thread = (threadId: string, wireId: string) =>
  logOp("chat.thread.create", chatThreadCreate(threadId, wireId, { slug: threadId }).payload);
const message = (messageId: string, threadId: string, body: string) =>
  logOp(
    "chat.message.append",
    chatMessageAppend(messageId, threadId, body, { authorUserId: OWNER }).payload,
  );

async function ownerAppend(h: SyncRelayHandler, ops: unknown[]) {
  const response = await h(
    request(OWNER, `/sync/${WORKSPACE}/log`, jsonBody({ originId: "origin-owner", ops })),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

async function ownerWrite(h: SyncRelayHandler, path: string, text: string) {
  const sha = await putBlob(h, OWNER, WORKSPACE, text);
  const seq = ownerSeq++;
  await ownerAppend(h, [
    logOp("moment.append", {
      momentId: `m-${seq}`,
      versionId: "main",
      objectId: `object-${path}`,
      path,
      recordedAtMs: 1000 + seq,
      operation: "write",
      payloadBeforeBlobSha256: null,
      payloadBeforePath: null,
      payloadAfterBlobSha256: sha,
      payloadAfterPath: path,
      metadata: { origin: "user" },
      beforePresent: "null",
    }),
  ]);
}

// The cookie names the person, as the account service would. Nothing else does.
function resolveActor(incoming: Request, workspaceId: string) {
  if (incoming.headers.has("cookie")) {
    const match = /^session=(\w+)$/u.exec(incoming.headers.get("cookie") ?? "");
    if (!match) throw new UnauthorizedError();
    return { userId: match[1]!, workspaceId };
  }
  return resolveTestActor(incoming, workspaceId);
}

async function seed(overrides: Partial<Parameters<typeof testHandler>[1]> = {}) {
  resetOpSeq();
  ownerSeq = 0;
  const storage = await testStorage();
  const h = testHandler(storage, {
    lookupUserDisplayName: (userId: string) => `Name ${userId}`,
    namedBrowserSessionLimits: limits,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    resolveActor,
    ...overrides,
  });
  expect(
    (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
  ).toBe(200);
  await ownerAppend(h, [
    channel(GROUP, "team"),
    thread("t-team", GROUP),
    message("msg-team", "t-team", "welcome to the team"),
    channel(GENERAL_CHANNEL_WIRE_ID, "general"),
    thread("t-general", GENERAL_CHANNEL_WIRE_ID),
    message("msg-general", "t-general", "SENTINEL general"),
    channel(DM, "someone", "dm"),
    thread("t-dm", DM),
    message("msg-dm", "t-dm", "SENTINEL direct message"),
    channel(AGENT, "bot", "agent"),
    thread("t-agent", AGENT),
    message("msg-agent", "t-agent", "SENTINEL agent chat"),
  ]);
  await ownerWrite(h, "docs/plan.md", "the plan");
  return { storage, h };
}

const refusalBytes = async (response: Response) => `${response.status}:${await response.text()}`;

// The same routes without the owner's scheme, as a recipient's page calls them.
function chat(h: SyncRelayHandler, path: string, userId = OWNER, init: RequestInit = {}) {
  return h(
    new Request(`http://relay.test/sync/named-chat/${path}`, {
      ...init,
      headers: {
        cookie: `session=${userId}`,
        origin: SHARE_WEB_ORIGIN,
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        ...Object.fromEntries(new Headers(init.headers)),
      },
    }),
  );
}

// A file's Comments are threads whose first create binds the file. The owner's
// desktop and their browser read the same threads.
const commentThread = (threadId: string, path: string) =>
  logOp("chat.thread.create", {
    threadId,
    title: "",
    createdAtMs: 2,
    linkedObjectId: `object-${path}`,
    linkedAtMs: 2,
    linkedPathHint: path,
  });
const comments = (path: string, query: Record<string, string> = {}) =>
  `messages?${new URLSearchParams({ shareId: OWNER_CHAT, path, limit: "50", ...query })}`;

async function commented(overrides: Parameters<typeof seed>[0] = {}) {
  const seeded = await seed(overrides);
  await ownerWrite(seeded.h, "docs/other.md", "another file");
  await ownerAppend(seeded.h, [
    commentThread("c-plan", "docs/plan.md"),
    message("msg-plan", "c-plan", "Is the hotel near the river?"),
    commentThread("c-other", "docs/other.md"),
    message("msg-other", "c-other", "SENTINEL another file's comment"),
  ]);
  return seeded;
}

// Share-web names the workspace under the owner's scheme, never a share or grant.
// The page's chat key is `owner:<workspace>`.
const OWNER_CHAT = `owner:${WORKSPACE}`;
const OWNER_ORIGIN = `relay:owner-browser:${OWNER}`;

function ownerChat(
  h: SyncRelayHandler,
  path: string,
  userId = OWNER,
  init: RequestInit = {},
  workspaceId = WORKSPACE,
) {
  return h(
    new Request(`http://relay.test/sync/named-chat/${path}`, {
      ...init,
      headers: {
        authorization: `DohcOwner ${workspaceId}`,
        cookie: `session=${userId}`,
        origin: SHARE_WEB_ORIGIN,
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        ...Object.fromEntries(new Headers(init.headers)),
      },
    }),
  );
}

const ownerPost = (fields: Record<string, unknown>) =>
  jsonBody({
    shareId: OWNER_CHAT,
    id: "o-1",
    body: "from the owner",
    authorKind: "human",
    ...fields,
  });

// The owner's log as their desktop pulls it.
async function ownerLog(h: SyncRelayHandler) {
  const log = await json(await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=500`)));
  return (
    log.ops as Array<{
      originId: string;
      opKind: string;
      payload?: Record<string, unknown>;
      payloadJson?: string;
    }>
  ).map((op) => ({
    originId: op.originId,
    opKind: op.opKind,
    payload: op.payload ?? (JSON.parse(op.payloadJson ?? "{}") as Record<string, unknown>),
  }));
}

function fenceOwner(storage: SyncRelayStorage) {
  const key = "account-deletion-key-at-least-32-bytes";
  const context = storage as unknown as StorageContext;
  initializeAccountDeletion(context, key);
  fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
}

describe("the owner's Chats and Comments in a browser", () => {
  it("answers the owner's wake read, and never a recipient's, through their share or the owner's scheme", async () => {
    const { h, storage } = await seed();
    storage.replaceChatRunners({
      accountId: OWNER,
      workspaceId: WORKSPACE,
      installId: "laptop",
      computerLabel: "Laptop",
      runners: [
        {
          agentId: "claude",
          handle: "claude",
          displayName: "Claude",
          enabled: true,
          memory: true,
        },
      ],
      nowMs: 2_000,
    });
    const posted = await ownerChat(
      h,
      "messages",
      OWNER,
      ownerPost({ channelWireId: GROUP, lane: "posts", body: "@claude book a table" }),
    );
    const { messageId, threadId } = (
      (await json(posted)) as { message: { messageId: string; threadId: string } }
    ).message;
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      channelWireId: GROUP,
      access: "read-write",
      recipientUserId: "ana",
    });
    const wakes = (share: string) =>
      jsonBody({ shareId: share, channelWireId: GROUP, messageId, threadId });
    const owned = await ownerChat(h, "wakes", OWNER, wakes(OWNER_CHAT));
    expect(owned.status, await owned.clone().text()).toBe(200);
    expect(await json(owned)).toMatchObject({ wakes: [{ agentName: "Claude" }] });
    // Ana reads the Group through the share, so only the wake read is refused.
    expect(
      (await chat(h, `messages?shareId=${shareId}&channelWireId=${GROUP}&limit=50`, "ana")).status,
    ).toBe(200);
    for (const response of [
      await chat(h, "wakes", "ana", wakes(shareId)),
      await ownerChat(h, "wakes", "ana", wakes(OWNER_CHAT)),
      await ownerChat(h, "wakes", "ana", wakes(shareId)),
    ]) {
      expect(response.status).toBe(404);
      expect((await response.text()).toLowerCase()).not.toContain("wake");
    }
  });

  it("refuses a post as an agent, and a read or post in General, a direct message or an agent chat", async () => {
    const { h } = await seed();
    const agent = await ownerChat(
      h,
      "messages",
      OWNER,
      ownerPost({
        channelWireId: GROUP,
        lane: "posts",
        authorKind: "agent",
        authorDisplayName: "Bot",
      }),
    );
    expect(agent.status).toBe(400);
    for (const wireId of [GENERAL_CHANNEL_WIRE_ID, DM, AGENT]) {
      const refused = await ownerChat(
        h,
        "messages",
        OWNER,
        ownerPost({ channelWireId: wireId, lane: "posts", id: `o-${wireId}` }),
      );
      expect(refused.status, wireId).toBe(404);
      expect(
        (await ownerChat(h, `messages?shareId=${OWNER_CHAT}&channelWireId=${wireId}&limit=50`))
          .status,
        wireId,
      ).toBe(404);
    }
    expect((await ownerLog(h)).some((op) => op.originId === OWNER_ORIGIN)).toBe(false);
  });

  it("reads, follows and posts on a file's Comments, bound to the file's object, and never a secret file's", async () => {
    let now = 50_000;
    const { h } = await commented({ nowMs: () => now });
    await ownerWrite(h, ".env", "SECRET=SENTINEL");
    const read = await ownerChat(h, comments("docs/plan.md"));
    expect(read.status, await read.clone().text()).toBe(200);
    const page = await json(read);
    expect(page).toMatchObject({
      shareId: OWNER_CHAT,
      path: "docs/plan.md",
      messages: [expect.objectContaining({ messageId: "msg-plan" })],
    });
    expect(JSON.stringify(page)).not.toContain("SENTINEL");
    const held = ownerChat(
      h,
      comments("docs/plan.md", { since: String(page.nextCursor), hold: "30000" }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const posted = await ownerChat(h, "messages", OWNER, ownerPost({ path: "docs/plan.md" }));
    expect(posted.status, await posted.clone().text()).toBe(200);
    expect(await json(posted)).toMatchObject({
      shareId: OWNER_CHAT,
      path: "docs/plan.md",
      message: { body: "from the owner", authorUserId: OWNER },
    });
    expect((await json(await held)).messages).toEqual([
      expect.objectContaining({ body: "from the owner" }),
    ]);
    // A retry later returns the same message rather than a conflict.
    now += 5_000;
    const retried = await ownerChat(h, "messages", OWNER, ownerPost({ path: "docs/plan.md" }));
    expect(retried.status, await retried.clone().text()).toBe(200);
    const ops = (await ownerLog(h)).filter((op) => op.originId === OWNER_ORIGIN);
    expect(ops).toHaveLength(2);
    // The engine refuses a file's thread without the time it was linked.
    expect(ops[0]).toMatchObject({
      opKind: "chat.thread.create",
      payload: { linkedObjectId: "object-docs/plan.md", linkedAtMs: 50_000 },
    });
    expect(ops[0]!.payload).not.toHaveProperty("linkedPath");
    for (const path of [".env", "docs/missing.md"]) {
      expect((await ownerChat(h, comments(path))).status, path).toBe(404);
      expect(
        (await ownerChat(h, "messages", OWNER, ownerPost({ path, id: `o-${path}` }))).status,
        path,
      ).toBe(404);
    }
  });

  it("refuses another account, a share recipient, another workspace, a fenced owner, another site and a wrong key like an unknown share", async () => {
    const { h, storage } = await commented();
    // Ana can edit a folder and post in the Group. Neither share opens the owner's scheme.
    for (const share of [
      { paths: ["docs"], access: "edit" },
      { channelWireId: GROUP, access: "read-write" },
    ])
      await createShare(h, OWNER, WORKSPACE, { ...share, recipientUserId: "ana" });
    expect(
      (await h(request("mallory", "/sync/workspaces", jsonBody({ workspaceId: OTHER_WORKSPACE }))))
        .status,
    ).toBe(200);
    const read = (userId = OWNER, init: RequestInit = {}, workspaceId = WORKSPACE) =>
      ownerChat(
        h,
        `messages?shareId=owner:${workspaceId}&since=0&limit=50`,
        userId,
        init,
        workspaceId,
      );
    const list = (userId = OWNER, workspaceId = WORKSPACE) =>
      ownerChat(h, `channels?workspaceId=${workspaceId}`, userId, {}, workspaceId);
    const write = (userId = OWNER, headers: Record<string, string> = {}, workspaceId = WORKSPACE) =>
      ownerChat(
        h,
        "messages",
        userId,
        {
          method: "POST",
          body: JSON.stringify({
            shareId: `owner:${workspaceId}`,
            channelWireId: GROUP,
            lane: "posts",
            id: "o-refused",
            body: "x",
            authorKind: "human",
          }),
          headers: { "content-type": "application/json", ...headers },
        },
        workspaceId,
      );
    const unknown = await refusalBytes(
      await chat(h, "messages?shareId=share-never&since=0&limit=50"),
    );
    expect(unknown.startsWith("404:")).toBe(true);
    expect((await read()).status).toBe(200);
    for (const [userId, workspaceId] of [
      ["ana", WORKSPACE],
      ["mallory", WORKSPACE],
      [OWNER, OTHER_WORKSPACE],
      [OWNER, "workspace-never"],
    ] as const) {
      const label = `${userId} ${workspaceId}`;
      expect(await refusalBytes(await read(userId, {}, workspaceId)), label).toBe(unknown);
      expect(await refusalBytes(await list(userId, workspaceId)), label).toBe(unknown);
      expect(await refusalBytes(await write(userId, {}, workspaceId)), label).toBe(unknown);
    }
    // The chat key names the workspace the owner's scheme names, and only that scheme opens it.
    expect(
      await refusalBytes(
        await ownerChat(h, "messages?shareId=owner:workspace-never&since=0&limit=50"),
      ),
    ).toBe(unknown);
    expect(
      await refusalBytes(await chat(h, `messages?shareId=${OWNER_CHAT}&since=0&limit=50`)),
    ).toBe(unknown);
    expect(await refusalBytes(await chat(h, `channels?workspaceId=${WORKSPACE}`))).not.toMatch(
      /^200:/u,
    );
    for (const headers of [
      { origin: "https://elsewhere.test" },
      { "x-dohc-relay-exchange-key": "wrong-key-wrong-key-wrong-key-wrong" },
    ] as Record<string, string>[]) {
      const label = JSON.stringify(headers);
      expect(await refusalBytes(await read(OWNER, { headers })), label).toBe(unknown);
      expect(await refusalBytes(await write(OWNER, headers)), label).toBe(unknown);
    }
    // With no cookie, the owner's form answers as an unknown share does with none.
    const signedOut = await refusalBytes(
      await h(
        new Request("http://relay.test/sync/named-chat/messages?shareId=share-never&since=0", {
          headers: { origin: SHARE_WEB_ORIGIN, "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY },
        }),
      ),
    );
    expect(signedOut.startsWith("200:")).toBe(false);
    expect(await refusalBytes(await read(OWNER, { headers: { cookie: "" } }))).toBe(signedOut);

    fenceOwner(storage);
    expect(await refusalBytes(await read())).toBe(unknown);
    expect(await refusalBytes(await list())).toBe(unknown);
    expect(await refusalBytes(await write())).toBe(unknown);
  });
});

it("reads and answers a file's Comments where Main has it, whatever a version did with it", async () => {
  const { h } = await commented();
  const sha = await putBlob(h, OWNER, WORKSPACE, "the plan");
  const changed = (objectId: string, path: string, before: string | null) =>
    logOp("moment.append", {
      momentId: `version-${objectId}-${path}`,
      versionId: "draft",
      objectId,
      path,
      recordedAtMs: 1,
      operation: before === null ? "write" : "rename",
      payloadBeforePath: before,
      payloadBeforeBlobSha256: before === null ? null : sha,
      payloadAfterPath: path,
      payloadAfterBlobSha256: sha,
      metadata: { origin: "user" },
    });
  await ownerAppend(h, [
    changed("object-docs/plan.md", "docs/plan.md", null),
    changed("object-docs/plan.md", ".env", "docs/plan.md"),
    changed("object-new", "docs/plan.md", null),
  ]);
  const read = await json(await ownerChat(h, comments("docs/plan.md")));
  expect((read.messages as { messageId: string }[]).map((each) => each.messageId)).toEqual([
    "msg-plan",
  ]);
  const reply = ownerPost({ path: "docs/plan.md", threadId: "c-plan" });
  expect((await ownerChat(h, "messages", OWNER, reply)).status).toBe(200);
});

it("keeps following a file's Comments when the file is renamed during the wait", async () => {
  const hub = new DiscussionActivityHub();
  const { h, storage } = await commented({ discussionActivity: hub });
  const { nextCursor } = await json(await ownerChat(h, comments("docs/plan.md")));
  let answered = false;
  const held = ownerChat(
    h,
    comments("docs/plan.md", { since: String(nextCursor), hold: "30000" }),
  ).finally(() => (answered = true));
  const waiting = () => vi.waitFor(() => expect(hub.stats().waiters).toBe(1));
  await waiting();
  const sha = await putBlob(h, OWNER, WORKSPACE, "the plan");
  await ownerAppend(h, [
    logOp("moment.append", {
      momentId: "rename-plan",
      versionId: "main",
      objectId: "object-docs/plan.md",
      path: "docs/trip.md",
      recordedAtMs: 5_000,
      operation: "rename",
      payloadBeforePath: "docs/plan.md",
      payloadBeforeBlobSha256: sha,
      payloadAfterPath: "docs/trip.md",
      payloadAfterBlobSha256: sha,
      metadata: { origin: "user" },
    }),
  ]);
  await waiting();
  expect(storage.ownerReach(WORKSPACE).objectPath("object-docs/plan.md")).toBe("docs/trip.md");
  expect(answered).toBe(false);
  // The page opens the file at its new path, and a comment there reaches both.
  const opened = await json(await ownerChat(h, comments("docs/trip.md")));
  expect(opened.messages).toEqual([expect.objectContaining({ messageId: "msg-plan" })]);
  const reply = ownerPost({ path: "docs/trip.md", threadId: "c-plan" });
  expect((await ownerChat(h, "messages", OWNER, reply)).status).toBe(200);
  expect((await json(await held)).messages).toEqual([
    expect.objectContaining({ body: "from the owner", threadId: "c-plan" }),
  ]);
});

it("keeps the owner's own Comments when the server didn't take a move of the file", async () => {
  const { h, storage } = await commented();
  const older = await putBlob(h, OWNER, WORKSPACE, "an older plan");
  await ownerAppend(h, [
    logOp("moment.append", {
      momentId: "stale-move",
      versionId: "main",
      objectId: "object-docs/plan.md",
      path: ".env",
      recordedAtMs: 1,
      operation: "rename",
      payloadBeforePath: "docs/plan.md",
      // Made from an older file.
      payloadBeforeBlobSha256: older,
      payloadAfterPath: ".env",
      payloadAfterBlobSha256: older,
      metadata: { origin: "user" },
    }),
  ]);
  expect(storage.ownerReach(WORKSPACE).objectPath("object-docs/plan.md")).toBe("docs/plan.md");
  const read = await json(await ownerChat(h, comments("docs/plan.md")));
  expect((read.messages as { messageId: string }[]).map((each) => each.messageId)).toEqual([
    "msg-plan",
  ]);
  const reply = ownerPost({ path: "docs/plan.md", threadId: "c-plan" });
  expect((await ownerChat(h, "messages", OWNER, reply)).status).toBe(200);
});
