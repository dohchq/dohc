import { parseAccessRule } from "@dohc/security-contract/access-rules";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import type { WorkspaceMembersView } from "@dohc/security-contract/workspace-members";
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
  json,
  jsonBody,
  logOp,
  putBlob,
  request,
  resetOpSeq,
  resolveTestActor,
  sha256,
  testHandler,
  testStorage,
} from "./testing";

// A member's workspace in a browser: share-web sends the account's cookie
// with its exchange key, and names the grant. The relay finds the person.

afterEach(() => {
  vi.useRealTimers();
  closeTestStorages();
});

const OWNER = "owner";
const WORKSPACE = "workspace-browser";
const GROUP = "wire-team";
const LATER_GROUP = "wire-later";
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
const channel = (
  wireId: string,
  name: string,
  kind: "channel" | "dm" | "agent" = "channel",
  type: "posts" | "chat" | "both" = "both",
) =>
  logOp(
    "chat.channel.create",
    chatChannelCreate(wireId, {
      channelId: `chan-${wireId}`,
      name,
      slug: name,
      kind,
      ...(kind === "channel" ? { type, purpose: "", folderPath: name } : {}),
    }).payload,
  );
const thread = (threadId: string, wireId: string) =>
  logOp("chat.thread.create", chatThreadCreate(threadId, wireId, { slug: threadId }).payload);
// A Group's chat: the oldest chat-lane thread is its one conversation.
const laneThread = (threadId: string, wireId: string) =>
  logOp(
    "chat.thread.create",
    chatThreadCreate(threadId, wireId, { slug: threadId, lane: "chat" }).payload,
  );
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

// `before` is the content a write replaces.
async function ownerWrite(h: SyncRelayHandler, path: string, text: string, before?: string) {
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
      payloadBeforeBlobSha256: before === undefined ? null : sha256(before),
      payloadBeforePath: before === undefined ? null : path,
      payloadAfterBlobSha256: sha,
      payloadAfterPath: path,
      metadata: { origin: "user" },
      beforePresent: before === undefined ? "null" : "present",
    }),
  ]);
  return sha;
}

// The owner sets, changes or clears a folder's rule as Members settings does.
async function ownerRule(
  h: SyncRelayHandler,
  folder: string,
  text: string | null,
): Promise<string> {
  const covers = (rule: { folders: Array<{ path: string }> }) =>
    rule.folders.some((entry) => entry.path === folder);
  const view = (await json(
    await h(request(OWNER, `/sync/${WORKSPACE}/members`)),
  )) as unknown as WorkspaceMembersView;
  const held = view.folderRules!.find(covers);
  const rule = text === null ? null : parseAccessRule(text)!;
  const response = await post(h, OWNER, `/sync/${WORKSPACE}/members/folder-rules`, {
    ...(held ? { ruleId: held.ruleId, revision: held.revision } : { folder }),
    ...(rule === null
      ? { clear: true }
      : {
          members: rule.members,
          people: [...rule.people].map(([email, level]) => ({ email, level })),
        }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (
    held?.ruleId ??
    ((await response.json()) as WorkspaceMembersView).folderRules!.find(covers)!.ruleId
  );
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

async function seed(
  activity = new DiscussionActivityHub(),
  overrides: Partial<Parameters<typeof testHandler>[1]> = {},
) {
  resetOpSeq();
  ownerSeq = 0;
  const storage = await testStorage();
  const h = testHandler(storage, {
    lookupUserDisplayName: (userId: string) => `Name ${userId}`,
    discussionActivity: activity,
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
  const planSha = await ownerWrite(h, "docs/plan.md", "the plan");
  return { storage, h, planSha, activity };
}

function post(h: SyncRelayHandler, as: string, path: string, body: Record<string, unknown> = {}) {
  return h(request(as, path, jsonBody(body)));
}

async function member(h: SyncRelayHandler, storage: SyncRelayStorage, userId: string) {
  const invite = await post(h, OWNER, `/sync/${WORKSPACE}/members/invites`, {
    email: `${userId}@dohc.test`,
    workspaceName: "Community",
  });
  expect(invite.status, await invite.clone().text()).toBe(200);
  const memberId = (
    (await json(invite)).people as Array<{ memberId: string; email: string | null }>
  ).find((person) => person.email === `${userId}@dohc.test`)!.memberId;
  const shares = await json(await h(request(userId, "/sync/shares")));
  const shareId = (shares.received as Array<Record<string, unknown>>).find(
    (row) => (row.selector as { kind?: string }).kind === "workspace",
  )!.shareId as string;
  const grantId = storage.listActiveShareGrantsForRecipient(shareId, userId)[0]!.grantId;
  return { memberId, shareId, grantId };
}

const setLevel = async (h: SyncRelayHandler, level: "view" | "comment" | "edit") =>
  expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, { level })).status).toBe(200);

function memberRead(
  h: SyncRelayHandler,
  path: string,
  grantId: string,
  userId: string,
  init: RequestInit = {},
) {
  return h(
    new Request(`http://relay.test${path}`, {
      ...init,
      headers: {
        authorization: `DohcMember ${grantId}`,
        cookie: `session=${userId}`,
        origin: SHARE_WEB_ORIGIN,
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        "x-dohc-relay-client-ip": "203.0.113.7",
        ...Object.fromEntries(new Headers(init.headers)),
      },
    }),
  );
}

const refusalBytes = async (response: Response) => `${response.status}:${await response.text()}`;

describe("a member reads the workspace through the link read routes", () => {
  it("reads the workspace's name, reached files, and log at View, Comment and Edit", async () => {
    const { h, storage, planSha } = await seed();
    const ana = await member(h, storage, "ana");
    for (const level of ["view", "comment", "edit"] as const) {
      await setLevel(h, level);
      const share = await memberRead(h, "/sync/link/share", ana.grantId, "ana");
      expect(share.status, await share.clone().text()).toBe(200);
      expect(await json(share)).toMatchObject({
        ok: true,
        access: level,
        subjectName: "Community",
      });
      const current = await memberRead(h, "/sync/link/current", ana.grantId, "ana");
      expect(current.status).toBe(200);
      const body = await json(current);
      expect(body).toMatchObject({
        access: level,
        subjectName: "Community",
        files: [expect.objectContaining({ path: "docs/plan.md", blobSha256: planSha })],
      });
      expect(JSON.stringify(body)).not.toContain("SENTINEL");
      const blob = await memberRead(h, `/sync/link/blobs/${planSha}`, ana.grantId, "ana");
      expect(blob.status).toBe(200);
      expect(await blob.text()).toBe("the plan");
      const currentLog = await memberRead(
        h,
        "/sync/link/log?since=0&limit=500&current=true",
        ana.grantId,
        "ana",
      );
      expect(currentLog.status).toBe(200);
      const log = await memberRead(h, "/sync/link/log?since=0&limit=500", ana.grantId, "ana");
      expect(log.status, level).toBe(200);
    }
  });

  // A rule's folder names stay on the relay, and a new account email reaches
  // browser reads within a minute, as it does the feed.
  it("never names a hidden folder in a share's answer, and follows the member's account email", async () => {
    let email = "ana@dohc.test",
      now = 10_000;
    const { h, storage } = await seed(undefined, {
      nowMs: () => now,
      lookupVerifiedUserEmail: async (userId: string) =>
        userId === "ana" ? email : `${userId}@dohc.test`,
    });
    const ana = await member(h, storage, "ana");
    await ownerRule(h, "Hidden Plans", "people:\n  ben@dohc.test: edit\n");
    await ownerRule(h, "docs", "people:\n  ana@dohc.test: edit\n");
    const paths = async () =>
      (
        (await json(await memberRead(h, "/sync/link/current", ana.grantId, "ana"))).files as Array<{
          path: string;
        }>
      ).map((file) => file.path);
    for (const route of ["/sync/link/share", "/sync/link/current"]) {
      const body = await memberRead(h, route, ana.grantId, "ana");
      expect(body.status).toBe(200);
      const text = await body.text();
      expect(text).not.toContain("Hidden Plans");
      expect(JSON.parse(text).effectiveSelector).not.toHaveProperty("reach");
    }
    expect(await paths()).toEqual(["docs/plan.md"]);
    email = "another@dohc.test";
    expect(await paths()).toEqual(["docs/plan.md"]);
    now += 60_000;
    expect(await paths()).toEqual([]);
  });

  it("refuses a removed member, an ended membership, a fenced owner and a forged person with the bytes of an unknown grant", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, storage, "ana");
    const ben = await member(h, storage, "ben");
    const unknown = await refusalBytes(
      await memberRead(h, "/sync/link/current", "grant-never", "ana"),
    );
    expect(unknown.startsWith("404:")).toBe(true);

    // Another member's cookie with Ana's grant: the person comes from the session.
    expect(await refusalBytes(await memberRead(h, "/sync/link/current", ana.grantId, "ben"))).toBe(
      unknown,
    );
    expect(
      await refusalBytes(await memberRead(h, "/sync/link/current", ana.grantId, "mallory")),
    ).toBe(unknown);
    // A claimed person in the request changes nothing.
    expect(
      await refusalBytes(
        await memberRead(h, "/sync/link/current", ana.grantId, "mallory", {
          headers: { "x-dohc-user-id": "ana", authorization: `DohcMember ${ana.grantId}` },
        }),
      ),
    ).toBe(unknown);
    // No exchange key, no cookie, or a link capability with it.
    for (const headers of [
      { "x-dohc-relay-exchange-key": "wrong-key-wrong-key-wrong-key-wrong" },
      { cookie: "" },
      { "x-dohc-link-profile-secret": "x" },
    ] as Record<string, string>[]) {
      expect(
        await refusalBytes(
          await memberRead(h, "/sync/link/current", ana.grantId, "ana", { headers }),
        ),
        JSON.stringify(headers),
      ).toBe(unknown);
    }
    // A workspace grant never reads as a link holder.
    expect(
      await refusalBytes(
        await h(
          request(null, "/sync/link/current", {
            headers: { authorization: `LinkCapability ${ana.grantId}` },
          }),
        ),
      ),
    ).toBe(unknown);

    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/${ben.memberId}/remove`)).status).toBe(
      200,
    );
    for (const route of [
      "/sync/link/share",
      "/sync/link/current",
      "/sync/link/log?since=0&limit=500&current=true",
    ]) {
      expect(await refusalBytes(await memberRead(h, route, ben.grantId, "ben")), route).toBe(
        unknown,
      );
    }

    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/end`)).status).toBe(200);
    expect(await refusalBytes(await memberRead(h, "/sync/link/current", ana.grantId, "ana"))).toBe(
      unknown,
    );
  });

  it("refuses a blob outside the workspace's files", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, storage, "ana");
    const unknown = await refusalBytes(
      await memberRead(h, "/sync/link/current", "grant-never", "ana"),
    );
    expect(
      (await h(request("other", "/sync/workspaces", jsonBody({ workspaceId: "elsewhere" }))))
        .status,
    ).toBe(200);
    const elsewhere = await putBlob(h, "other", "elsewhere", "another workspace");
    expect(
      await refusalBytes(await memberRead(h, `/sync/link/blobs/${elsewhere}`, ana.grantId, "ana")),
    ).toBe(unknown);
    expect(
      await refusalBytes(
        await memberRead(h, `/sync/link/blobs/${sha256("never stored")}`, ana.grantId, "ana"),
      ),
    ).toBe(unknown);
  });

  // docs/engineering/security-boundaries.md, "Share history needs Edit".
  it("reads a file's earlier versions only where the member has Edit on it, on every route", async () => {
    const { h, storage, planSha } = await seed();
    const ana = await member(h, storage, "ana");
    await ownerWrite(h, "docs/plan.md", "the new plan", "the plan");
    await ownerRule(h, "view", "members: view\n");
    const viewOld = await ownerWrite(h, "view/a.md", "view old");
    const viewCurrent = await ownerWrite(h, "view/a.md", "view current", "view old");
    const routes = {
      named: (path: string) => h(request("ana", `/sync/shares/${ana.shareId}/${path}`)),
      link: (path: string) => memberRead(h, `/sync/link/${path}`, ana.grantId, "ana"),
    };
    const reads = async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(routes).map(async ([name, read]) => {
            const log = await read("log?since=0&limit=500");
            expect(log.status, name).toBe(200);
            const text = await log.text();
            const blobs = [];
            for (const sha of [planSha, viewOld, viewCurrent])
              blobs.push((await read(`blobs/${sha}`)).status);
            return [name, { old: text.includes(planSha), viewOld: text.includes(viewOld), blobs }];
          }),
        ),
      );
    const history = { old: true, viewOld: false, blobs: [200, 404, 200] };
    const current = { old: false, viewOld: false, blobs: [404, 404, 200] };
    await setLevel(h, "edit");
    expect(await reads()).toEqual({ named: history, link: history });
    await setLevel(h, "view");
    expect(await reads()).toEqual({ named: current, link: current });
    const role = await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana.memberId}/role`, {
      role: "admin",
    });
    expect(role.status, await role.clone().text()).toBe(200);
    expect((await reads()).named).toMatchObject({ old: true, blobs: [200, 200, 200] });
  });
});

function ownerRead(
  h: SyncRelayHandler,
  path: string,
  workspaceId: string,
  userId: string,
  init: RequestInit = {},
) {
  return memberRead(h, path, "", userId, {
    ...init,
    headers: {
      authorization: `DohcOwner ${workspaceId}`,
      ...Object.fromEntries(new Headers(init.headers)),
    },
  });
}

describe("the owner reads their own workspace through the link read routes", () => {
  it("refuses another account, a member, a missing credential, another site and a fenced owner like an unknown grant", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, storage, "ana");
    const unknown = await refusalBytes(
      await memberRead(h, "/sync/link/current", "grant-never", "ana"),
    );
    expect(unknown.startsWith("404:")).toBe(true);
    expect((await ownerRead(h, "/sync/link/current", WORKSPACE, OWNER)).status).toBe(200);
    // A member, another account, or a workspace that does not exist.
    for (const [workspaceId, userId] of [
      [WORKSPACE, "ana"],
      [WORKSPACE, "mallory"],
      ["workspace-never", OWNER],
      // A member's grant never names a workspace under the owner's scheme.
      [ana.grantId, OWNER],
    ] as const) {
      expect(
        await refusalBytes(await ownerRead(h, "/sync/link/current", workspaceId, userId)),
        `${workspaceId} ${userId}`,
      ).toBe(unknown);
    }
    for (const headers of [
      { "x-dohc-relay-exchange-key": "wrong-key-wrong-key-wrong-key-wrong" },
      { cookie: "" },
      { origin: "https://elsewhere.test" },
      { "x-dohc-link-profile-secret": "x" },
      { "x-dohc-user-id": OWNER, cookie: "session=mallory" },
    ] as Record<string, string>[]) {
      expect(
        await refusalBytes(await ownerRead(h, "/sync/link/current", WORKSPACE, OWNER, { headers })),
        JSON.stringify(headers),
      ).toBe(unknown);
    }
    const key = "account-deletion-key-at-least-32-bytes";
    const context = storage as unknown as StorageContext;
    initializeAccountDeletion(context, key);
    fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
    for (const route of [
      "/sync/link/share",
      "/sync/link/current",
      "/sync/link/log?since=0&limit=500",
    ]) {
      expect(await refusalBytes(await ownerRead(h, route, WORKSPACE, OWNER)), route).toBe(unknown);
    }
  });
});

describe("a browser's list of the account's workspaces", () => {
  const list = (h: SyncRelayHandler, userId: string, headers: Record<string, string> = {}) =>
    h(
      new Request("http://relay.test/sync/members/workspaces", {
        headers: {
          cookie: `session=${userId}`,
          origin: SHARE_WEB_ORIGIN,
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
          ...headers,
        },
      }),
    );

  it("answers only share-web, with the account's cookie and the exchange key", async () => {
    const { h } = await seed();
    expect((await list(h, OWNER)).status).toBe(200);
    for (const headers of [
      { "x-dohc-relay-exchange-key": "wrong-key-wrong-key-wrong-key-wrong" },
      { origin: "https://elsewhere.test" },
    ] as Record<string, string>[])
      expect((await list(h, OWNER, headers)).status, JSON.stringify(headers)).toBe(404);
    // A computer lists its account's workspaces through the account routes instead.
    expect((await h(request(OWNER, "/sync/members/workspaces"))).status).toBe(404);
    const posted = await h(
      new Request("http://relay.test/sync/members/workspaces", {
        method: "POST",
        headers: {
          cookie: `session=${OWNER}`,
          origin: SHARE_WEB_ORIGIN,
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        },
      }),
    );
    expect(posted.status).toBe(405);
  });
});

function chat(h: SyncRelayHandler, path: string, userId: string, init: RequestInit = {}) {
  return h(
    new Request(`http://relay.test/sync/named-chat/${path}`, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        cookie: `session=${userId}`,
        origin: SHARE_WEB_ORIGIN,
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
      },
    }),
  );
}

describe("a member's Chats in a browser", () => {
  it("lists every Group the membership reaches, and never General, a direct message or an agent chat", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, storage, "ana");
    const listed = await chat(h, `channels?grantId=${ana.grantId}`, "ana");
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(await json(listed)).toMatchObject({
      shareId: ana.shareId,
      userId: "ana",
      moderates: false,
      channels: [{ channelWireId: GROUP, name: "team", kind: "channel", access: "read-write" }],
    });
    await setLevel(h, "view");
    expect(await json(await chat(h, `channels?grantId=${ana.grantId}`, "ana"))).toMatchObject({
      channels: [{ channelWireId: GROUP, access: "read-only" }],
    });
    expect((await chat(h, `channels?grantId=${ana.grantId}`, "ben")).status).toBe(404);
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana.memberId}/role`, { role: "admin" }))
        .status,
    ).toBe(200);
    expect(await json(await chat(h, `channels?grantId=${ana.grantId}`, "ana"))).toMatchObject({
      moderates: true,
    });
  });

  it("ends a held follow when the member is removed", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, storage, "ana");
    const page = await json(
      await chat(h, `messages?shareId=${ana.shareId}&since=0&limit=50`, "ana"),
    );
    const held = chat(
      h,
      `messages?shareId=${ana.shareId}&since=${page.nextCursor}&hold=30000&limit=50`,
      "ana",
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana.memberId}/remove`)).status).toBe(
      200,
    );
    expect((await held).status).toBe(404);
  });

  it("posts in a Group at Comment, and refuses a post at View", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, storage, "ana");
    const posted = await chat(
      h,
      "messages",
      "ana",
      jsonBody({
        shareId: ana.shareId,
        channelWireId: GROUP,
        id: "r-1",
        lane: "posts",
        body: "hello team",
        authorKind: "human",
      }),
    );
    expect(posted.status, await posted.clone().text()).toBe(200);
    expect(await json(posted)).toMatchObject({
      shareId: ana.shareId,
      channelWireId: GROUP,
      message: { body: "hello team", authorUserId: "ana" },
    });
    for (const wireId of [GENERAL_CHANNEL_WIRE_ID, DM, AGENT]) {
      expect(
        (
          await chat(
            h,
            "messages",
            "ana",
            jsonBody({
              shareId: ana.shareId,
              channelWireId: wireId,
              id: `r-${wireId}`,
              lane: "posts",
              body: "x",
              authorKind: "human",
            }),
          )
        ).status,
        wireId,
      ).toBe(404);
    }
    await setLevel(h, "view");
    expect(
      (
        await chat(
          h,
          "messages",
          "ana",
          jsonBody({
            shareId: ana.shareId,
            channelWireId: GROUP,
            id: "r-2",
            lane: "posts",
            body: "x",
            authorKind: "human",
          }),
        )
      ).status,
    ).toBe(403);
  });

  it("starts a post, replies in a reached Group's threads, and refuses a reply to a thread outside the Group", async () => {
    const { h, storage } = await seed();
    await ownerAppend(h, [
      laneThread("t-team-chat", GROUP),
      message("msg-chat", "t-team-chat", "anyone free?"),
      commentThread("c-plan", "docs/plan.md"),
      message("msg-plan", "c-plan", "a comment"),
    ]);
    const ana = await member(h, storage, "ana");
    const send = (body: Record<string, unknown>) =>
      chat(
        h,
        "messages",
        "ana",
        jsonBody({ shareId: ana.shareId, channelWireId: GROUP, authorKind: "human", ...body }),
      );

    const started = await send({ id: "p-1", lane: "posts", body: "new post" });
    expect(started.status, await started.clone().text()).toBe(200);
    const post = (await json(started)).message as { threadId: string };
    expect(post).toMatchObject({ lane: "posts", parentMessageId: null, startsPost: true });
    expect(post.threadId).not.toBe("t-team");

    const replied = await send({ id: "p-2", threadId: "t-team", body: "a reply" });
    expect(replied.status, await replied.clone().text()).toBe(200);
    expect((await json(replied)).message).toMatchObject({
      threadId: "t-team",
      lane: "posts",
      parentMessageId: null,
      body: "a reply",
      startsPost: false,
    });

    // The Group's chat is one conversation: a new chat message joins it, and a reply names the message it answers.
    const chatted = await send({ id: "p-3", lane: "chat", body: "I am" });
    expect(chatted.status, await chatted.clone().text()).toBe(200);
    expect((await json(chatted)).message).toMatchObject({
      threadId: "t-team-chat",
      lane: "chat",
      parentMessageId: null,
    });
    const answered = await send({
      id: "p-4",
      threadId: "t-team-chat",
      parentMessageId: "msg-chat",
      body: "same",
    });
    expect(answered.status, await answered.clone().text()).toBe(200);
    expect((await json(answered)).message).toMatchObject({
      threadId: "t-team-chat",
      parentMessageId: "msg-chat",
    });

    // A thread in General, a direct message, an agent chat or a file's Comments is outside this Group.
    for (const threadId of ["t-general", "t-dm", "t-agent", "c-plan", "t-missing"]) {
      expect((await send({ id: `x-${threadId}`, threadId, body: "x" })).status, threadId).toBe(404);
    }
    // A post's replies stay in its thread; only the chat answers one message.
    expect(
      (await send({ id: "x-parent", threadId: "t-team", parentMessageId: "msg-team", body: "x" }))
        .status,
    ).toBe(400);
    expect((await send({ id: "x-lane", lane: "feed", body: "x" })).status).toBe(400);
    expect(
      (await send({ id: "x-both", threadId: "t-team", lane: "posts", body: "x" })).status,
    ).toBe(400);
  });
});

// The owner hides a Group from every member with its rule.
async function hideGroup(h: SyncRelayHandler, wireId: string) {
  const response = await h(
    request(OWNER, `/sync/${WORKSPACE}/members/groups/${wireId}/rule`, {
      ...jsonBody({ level: "none" }),
      method: "PUT",
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

describe("a Group whose rule hides it, in a browser", () => {
  it("leaves the list, the follow and a read by name, and refuses a post", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, storage, "ana");
    await ownerAppend(h, [
      channel(LATER_GROUP, "later"),
      thread("t-later", LATER_GROUP),
      message("msg-later", "t-later", "still here"),
    ]);
    await hideGroup(h, GROUP);

    const listed = await json(await chat(h, `channels?grantId=${ana.grantId}`, "ana"));
    expect(
      (listed.channels as Array<{ channelWireId: string }>).map((c) => c.channelWireId),
    ).toEqual([LATER_GROUP]);
    const followed = await chat(h, `messages?shareId=${ana.shareId}&since=0&limit=50`, "ana");
    expect(followed.status).toBe(200);
    const text = await followed.text();
    expect(text).toContain("still here");
    expect(text).not.toContain("welcome to the team");
    expect(text).not.toContain(GROUP);
    expect(
      (await chat(h, `messages?shareId=${ana.shareId}&channelWireId=${GROUP}`, "ana")).status,
    ).toBe(404);
    expect(
      (await chat(h, `messages?shareId=${ana.shareId}&channelWireId=${LATER_GROUP}`, "ana")).status,
    ).toBe(200);
    const posted = await chat(
      h,
      "messages",
      "ana",
      jsonBody({
        shareId: ana.shareId,
        channelWireId: GROUP,
        id: "r-hidden",
        lane: "posts",
        body: "x",
        authorKind: "human",
      }),
    );
    expect(posted.status).toBe(404);
  });
});

// A file's Comments are threads whose first create binds the file. The owner's
// desktop and every member read the same threads.
const commentThread = (threadId: string, path: string) =>
  logOp("chat.thread.create", {
    threadId,
    title: "",
    createdAtMs: 2,
    linkedObjectId: `object-${path}`,
    linkedAtMs: 2,
    linkedPathHint: path,
  });
const comments = (shareId: string, path: string, query: Record<string, string> = {}) =>
  `messages?${new URLSearchParams({ shareId, path, limit: "50", ...query })}`;

async function commented(overrides: Parameters<typeof seed>[1] = {}) {
  const seeded = await seed(undefined, overrides);
  await ownerWrite(seeded.h, "docs/other.md", "another file");
  await ownerAppend(seeded.h, [
    commentThread("c-plan", "docs/plan.md"),
    message("msg-plan", "c-plan", "Is the hotel near the river?"),
    commentThread("c-other", "docs/other.md"),
    message("msg-other", "c-other", "SENTINEL another file's comment"),
  ]);
  return seeded;
}

describe("a member's file Comments in a browser", () => {
  it("reads a file's Comments at View, Comment and Edit, and no other file's or Group's", async () => {
    const { h, storage } = await commented();
    const ana = await member(h, storage, "ana");
    for (const level of ["view", "comment", "edit"] as const) {
      await setLevel(h, level);
      const read = await chat(h, comments(ana.shareId, "docs/plan.md"), "ana");
      expect(read.status, await read.clone().text()).toBe(200);
      const page = await json(read);
      expect(page).toMatchObject({
        shareId: ana.shareId,
        path: "docs/plan.md",
        olderCursor: null,
        messages: [
          expect.objectContaining({ messageId: "msg-plan", body: "Is the hotel near the river?" }),
        ],
      });
      expect(page.messages).toHaveLength(1);
      expect(JSON.stringify(page)).not.toContain("SENTINEL");
    }
  });

  it("posts a Comment on the file at Comment and Edit that the owner reads on the file, and refuses one at View", async () => {
    const { h, storage } = await commented();
    const ana = await member(h, storage, "ana");
    for (const level of ["comment", "edit"] as const) {
      await setLevel(h, level);
      const posted = await chat(
        h,
        "messages",
        "ana",
        jsonBody({
          shareId: ana.shareId,
          path: "docs/plan.md",
          id: `r-${level}`,
          body: `from ${level}`,
          authorKind: "human",
        }),
      );
      expect(posted.status, await posted.clone().text()).toBe(200);
      expect(await json(posted)).toMatchObject({
        shareId: ana.shareId,
        path: "docs/plan.md",
        message: { body: `from ${level}`, authorUserId: "ana", authorDisplayName: "Name ana" },
      });
    }
    // The owner's log binds each new thread to the file's object, as the desktop's own Comments do.
    const log = await json(await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=500`)));
    const ops = (
      log.ops as Array<{ opKind: string; payload?: Record<string, unknown>; payloadJson?: string }>
    ).map((op) => ({
      opKind: op.opKind,
      payload: op.payload ?? (JSON.parse(op.payloadJson ?? "{}") as Record<string, unknown>),
    }));
    const post = ops.find(
      (op) => op.opKind === "chat.message.append" && op.payload.body === "from comment",
    )!;
    expect(
      ops.find(
        (op) => op.opKind === "chat.thread.create" && op.payload.threadId === post.payload.threadId,
      )?.payload,
    ).toMatchObject({ linkedObjectId: "object-docs/plan.md", linkedAtMs: expect.any(Number) });
    const read = await json(await chat(h, comments(ana.shareId, "docs/plan.md"), "ana"));
    expect((read.messages as Array<{ body: string }>).map((item) => item.body)).toEqual([
      "from edit",
      "from comment",
      "Is the hotel near the river?",
    ]);
    // A reply joins a thread on this file.
    const reply = await chat(
      h,
      "messages",
      "ana",
      jsonBody({
        shareId: ana.shareId,
        path: "docs/plan.md",
        id: "r-reply",
        threadId: "c-plan",
        body: "thanks",
        authorKind: "human",
      }),
    );
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await json(reply)).toMatchObject({ message: { threadId: "c-plan", body: "thanks" } });

    await setLevel(h, "view");
    const refused = await chat(
      h,
      "messages",
      "ana",
      jsonBody({
        shareId: ana.shareId,
        path: "docs/plan.md",
        id: "r-view",
        body: "x",
        authorKind: "human",
      }),
    );
    expect(refused.status).toBe(403);
  });

  it("refuses a removed member, an ended membership, a fenced owner, a forged person and a path outside reach like an unknown share", async () => {
    const { h, storage } = await commented();
    const ana = await member(h, storage, "ana");
    const ben = await member(h, storage, "ben");
    const read = (shareId: string, userId: string, path = "docs/plan.md") =>
      chat(h, comments(shareId, path), userId);
    const write = (shareId: string, userId: string, fields: Record<string, unknown> = {}) =>
      chat(
        h,
        "messages",
        userId,
        jsonBody({
          shareId,
          path: "docs/plan.md",
          id: "r-refused",
          body: "x",
          authorKind: "human",
          ...fields,
        }),
      );
    const unknown = await refusalBytes(await read("share-never", "ana"));
    expect(unknown.startsWith("404:")).toBe(true);
    expect(await refusalBytes(await write("share-never", "ana"))).toBe(unknown);

    // The person comes from the session: a stranger's cookie with Ana's share, or a claimed author.
    expect(await refusalBytes(await read(ana.shareId, "mallory"))).toBe(unknown);
    expect(await refusalBytes(await write(ana.shareId, "mallory"))).toBe(unknown);
    expect((await write(ana.shareId, "ana", { authorUserId: "ben" })).status).not.toBe(200);
    // A path the workspace share does not reach: a missing file, a secret, another file's thread, a Group's thread.
    for (const path of ["docs/missing.md", ".env", "../docs/plan.md"]) {
      expect(await refusalBytes(await read(ana.shareId, "ana", path)), path).toBe(unknown);
      expect(
        await refusalBytes(
          await chat(
            h,
            "messages",
            "ana",
            jsonBody({
              shareId: ana.shareId,
              path,
              id: `r-${path}`,
              body: "x",
              authorKind: "human",
            }),
          ),
        ),
        path,
      ).toBe(unknown);
    }
    for (const threadId of ["c-other", "t-team"]) {
      expect(await refusalBytes(await write(ana.shareId, "ana", { threadId })), threadId).toBe(
        unknown,
      );
    }
    // A path and a Group together name nothing.
    expect(
      await refusalBytes(
        await chat(h, comments(ana.shareId, "docs/plan.md", { channelWireId: GROUP }), "ana"),
      ),
    ).toBe(unknown);

    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/${ben.memberId}/remove`)).status).toBe(
      200,
    );
    expect(await refusalBytes(await read(ben.shareId, "ben"))).toBe(unknown);
    expect(await refusalBytes(await write(ben.shareId, "ben"))).toBe(unknown);

    const key = "account-deletion-key-at-least-32-bytes";
    const context = storage as unknown as StorageContext;
    initializeAccountDeletion(context, key);
    fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
    expect(await refusalBytes(await read(ana.shareId, "ana"))).toBe(unknown);
    expect(await refusalBytes(await write(ana.shareId, "ana"))).toBe(unknown);
  });
});

it("filters member browser feeds and blobs and stops an open download when folder reach changes", async () => {
  const { h, storage, planSha } = await seed();
  const ana = await member(h, storage, "ana");
  const download = await memberRead(h, `/sync/link/blobs/${planSha}`, ana.grantId, "ana");
  expect(download.status).toBe(200);
  const context = storage as StorageContext;
  context.tx(() =>
    context.db
      .prepare(
        `INSERT INTO sync_relay_access_rules (workspace_id,folder,rule_text,from_seq,to_seq) VALUES (?,'docs','',100,NULL)`,
      )
      .run(WORKSPACE),
  );
  await expect(download.text()).rejects.toThrow();
  const current = await json(await memberRead(h, "/sync/link/current", ana.grantId, "ana"));
  expect(current.files).toEqual([]);
  const feed = await json(
    await memberRead(h, "/sync/link/log?since=0&limit=500", ana.grantId, "ana"),
  );
  expect(JSON.stringify(feed)).not.toContain("docs/plan.md");
  const hidden = await memberRead(h, `/sync/link/blobs/${planSha}`, ana.grantId, "ana");
  const missing = await memberRead(h, `/sync/link/blobs/${sha256("missing")}`, ana.grantId, "ana");
  expect(await refusalBytes(hidden)).toBe(await refusalBytes(missing));
});

// The owner's own workspace in a browser: share-web names the workspace under
// the owner's scheme, never a share or grant. The page's chat key is `owner:<workspace>`.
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

const ownerPost = (fields: Record<string, unknown>, shareId = OWNER_CHAT) =>
  jsonBody({ shareId, id: "o-1", body: "from the owner", authorKind: "human", ...fields });

// The test relay's clock.
const RELAY_NOW = 2_000;

// The owner's laptop and Mac both have Claude; `memory` says which remembers.
function declareClaude(storage: SyncRelayStorage, memory: { laptop: boolean; mac: boolean }) {
  for (const [installId, computerLabel, remembers] of [
    ["laptop", "Laptop", memory.laptop],
    ["mac", "Mac", memory.mac],
  ] as const)
    storage.replaceChatRunners({
      accountId: OWNER,
      workspaceId: WORKSPACE,
      installId,
      computerLabel,
      runners: [
        {
          agentId: "claude",
          handle: "claude",
          displayName: "Claude",
          enabled: true,
          ...(remembers ? { memory: true } : {}),
        },
      ],
      nowMs: RELAY_NOW,
    });
}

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
  it("never answers a member's wake read, through their grant or the owner's scheme", async () => {
    const { h, storage } = await seed();
    declareClaude(storage, { laptop: true, mac: false });
    const posted = await ownerChat(
      h,
      "messages",
      OWNER,
      ownerPost({ channelWireId: GROUP, lane: "posts", body: "@claude book a table" }),
    );
    const { messageId, threadId } = (
      (await json(posted)) as {
        message: { messageId: string; threadId: string };
      }
    ).message;
    const message = { messageId, threadId };
    const ana = await member(h, storage, "ana");
    await setLevel(h, "edit");
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana.memberId}/role`, { role: "admin" }))
        .status,
    ).toBe(200);
    for (const response of [
      await chat(
        h,
        "wakes",
        "ana",
        jsonBody({ shareId: ana.shareId, channelWireId: GROUP, ...message }),
      ),
      await ownerChat(
        h,
        "wakes",
        "ana",
        jsonBody({ shareId: OWNER_CHAT, channelWireId: GROUP, ...message }),
      ),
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
    const read = await ownerChat(h, comments(OWNER_CHAT, "docs/plan.md"));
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
      comments(OWNER_CHAT, "docs/plan.md", { since: String(page.nextCursor), hold: "30000" }),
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
      expect((await ownerChat(h, comments(OWNER_CHAT, path))).status, path).toBe(404);
      expect(
        (await ownerChat(h, "messages", OWNER, ownerPost({ path, id: `o-${path}` }))).status,
        path,
      ).toBe(404);
    }
  });

  it("refuses another account, a member, another workspace, a fenced owner, another site and a wrong key like an unknown share", async () => {
    const { h, storage } = await commented();
    await member(h, storage, "ana");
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
      await chat(h, "messages?shareId=share-never&since=0&limit=50", OWNER),
    );
    expect(unknown.startsWith("404:")).toBe(true);
    expect((await read()).status).toBe(200);
    for (const [userId, workspaceId] of [
      ["ana", WORKSPACE],
      ["mallory", WORKSPACE],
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
      await refusalBytes(await chat(h, `messages?shareId=${OWNER_CHAT}&since=0&limit=50`, OWNER)),
    ).toBe(unknown);
    expect(
      await refusalBytes(await chat(h, `channels?workspaceId=${WORKSPACE}`, OWNER)),
    ).not.toMatch(/^200:/u);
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
