import { createECDH } from "node:crypto";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import type { RelayNoticePage } from "@dohc/workspace-contracts/relay";
import { afterEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { StorageContext } from "./storage/context";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  json,
  jsonBody,
  logOp,
  request,
  resetOpSeq,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "workspace-mentions";
const EVENTS = "wire-events";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const NAMES: Record<string, string> = {
  owner: "Kim",
  ana: "Ana",
  bo: "Bo",
  ben: "Ben",
  cara: "Cara",
};
const browserKey = createECDH("prime256v1");
browserKey.generateKeys();

function channel(wireId: string, name: string, folderPath = name) {
  return logOp(
    "chat.channel.create",
    chatChannelCreate(wireId, {
      channelId: `chan-${wireId}`,
      name,
      slug: name,
      kind: "channel",
      type: "both",
      purpose: "",
      folderPath,
    }).payload,
  );
}

function thread(threadId: string, wireId: string, slug: string) {
  return logOp("chat.thread.create", chatThreadCreate(threadId, wireId, { slug }).payload);
}

function post(h: SyncRelayHandler, as: string, path: string, body: Record<string, unknown> = {}) {
  return h(request(as, path, jsonBody(body)));
}

// The owner's workspace has a canvas whose Room is #events, with a welcome
// message from the owner, and General, which a canvas share never reaches.
// A recipient sees the Room by the share's name, Print fair.
async function seed(names: Record<string, string> = NAMES) {
  resetOpSeq();
  const storage = (await testStorage({ pushConfigured: true })) as StorageContext;
  const h = testHandler(storage, {
    lookupUserDisplayName: (userId: string) => names[userId] ?? null,
  });
  expect((await post(h, OWNER, "/sync/workspaces", { workspaceId: WORKSPACE })).status).toBe(200);
  const ownerSays = async (messageId: string, threadId: string, body: string) => {
    const response = await post(h, OWNER, `/sync/${WORKSPACE}/log`, {
      originId: "origin-owner",
      ops: [
        {
          ...logOp(
            "chat.message.append",
            chatMessageAppend(messageId, threadId, body, { authorUserId: OWNER }).payload,
          ),
          originSeq: storage.maxOriginSeq(WORKSPACE, "origin-owner") + 1,
        },
      ],
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const ownerOps = await post(h, OWNER, `/sync/${WORKSPACE}/log`, {
    originId: "origin-owner",
    ops: [
      channel(EVENTS, "events", CANVAS),
      thread("t-events", EVENTS, "events"),
      thread("t-quiet", EVENTS, "quiet"),
      channel(GENERAL_CHANNEL_WIRE_ID, "general"),
      thread("t-general", GENERAL_CHANNEL_WIRE_ID, "general"),
    ],
  });
  expect(ownerOps.status, await ownerOps.clone().text()).toBe(200);
  await ownerSays("welcome", "t-events", "welcome to events");

  const seqs = new Map<string, number>();
  // The owner shares the canvas with someone, who opens it and talks in its Room.
  const recipient = async (userId: string) => {
    const shared = await post(h, OWNER, `/sync/${WORKSPACE}/canvas-shares`, {
      canvasFolder: CANVAS,
      channelWireId: EVENTS,
      recipientEmail: `${userId}@dohc.test`,
      subjectName: "Print fair",
      access: "comment",
      lists: [],
    });
    expect(shared.status, await shared.clone().text()).toBe(200);
    const { shareId: canvasShareId, roomShareId: shareId } = (await json(shared)) as {
      shareId: string;
      roomShareId: string;
    };
    expect((await h(request(userId, "/sync/shares"))).status).toBe(200);
    expect((await h(request(userId, `/sync/shares/${shareId}/access`))).status).toBe(200);
    return {
      shareId,
      canvasShareId,
      async says(messageId: string, threadId: string, body: string) {
        const seq = seqs.get(userId) ?? 0;
        const response = await post(h, userId, `/sync/shares/${shareId}/log`, {
          originId: `origin-${userId}`,
          ops: [
            {
              ...logOp(
                "chat.message.append",
                chatMessageAppend(messageId, threadId, body, { authorUserId: userId }).payload,
              ),
              originSeq: seq,
            },
          ],
        });
        expect(response.status, await response.clone().text()).toBe(200);
        seqs.set(userId, seq + 1);
      },
    };
  };
  const bindPush = (userId: string, accountName: string = names[userId] ?? "") =>
    storage.bindPushSubscription({
      installationId: `installation-${userId}`.padEnd(22, "0"),
      userId,
      sessionId: `session-${userId}`,
      sessionExpiresAtMs: Date.now() + 1_000_000,
      endpoint: `https://push.example.test/send/${userId}`,
      p256dh: browserKey.getPublicKey().toString("base64url"),
      auth: Buffer.alloc(16, 7).toString("base64url"),
      vapidKeyId: "a".repeat(64),
      browserExpiresAtMs: null,
      nowMs: Date.now(),
      accountName,
    });
  const pushes = (userId: string) =>
    storage.db
      .prepare(
        "SELECT message_id, reason FROM sync_relay_push_deliveries WHERE account_user_id = ? ORDER BY rowid",
      )
      .all(userId)
      .map((row) => ({ message: String(row.message_id), reason: String(row.reason) }));
  const noticePage = async (userId: string, cursor?: string) => {
    const query = cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const response = await h(request(userId, `/sync/notices?limit=200${query}`));
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as RelayNoticePage;
  };
  const chatPage = async (userId: string, cursor?: string) => {
    const { notices, nextCursor } = await noticePage(userId, cursor);
    return { notices: notices.filter((row) => row.kind === "chat-message"), nextCursor };
  };
  return {
    storage,
    h,
    ownerSays,
    recipient,
    bindPush,
    notices: async (userId: string) => (await chatPage(userId)).notices,
    chatPage,
    noticePage,
    pushes,
  };
}

describe("mention and reply Notices", () => {
  it("tells a recipient the owner mentioned them, through the canvas share", async () => {
    const s = await seed();
    const ana = await s.recipient("ana");
    s.bindPush("ana");
    await s.ownerSays("hey", "t-events", "@Ana can you bring the chairs?");
    expect(await s.notices("ana")).toEqual([
      expect.objectContaining({
        kind: "chat-message",
        senderKind: "person",
        senderUserId: OWNER,
        senderLabel: "Kim",
        title: "Kim mentioned you in #Print fair",
        body: "@Ana can you bring the chairs?",
        workspaceId: null,
        recipientShareId: ana.shareId,
        target: { share: ana.shareId, thread: "t-events", message: "hey" },
        originInstallId: "relay",
      }),
    ]);
    expect(s.pushes("ana")).toEqual([{ message: "hey", reason: "mention" }]);
  });

  it("tells earlier human authors in the thread about a reply, and never the author", async () => {
    const s = await seed();
    const ana = await s.recipient("ana");
    await ana.says("first", "t-events", "count me in");
    expect((await s.notices(OWNER)).map((row) => row.title)).toEqual(["Ana replied in #events"]);
    expect(await s.notices("ana")).toEqual([]);
    await s.ownerSays("second", "t-events", "great, thanks");
    expect(await s.notices("ana")).toEqual([
      expect.objectContaining({
        title: "Kim replied in #Print fair",
        target: { share: ana.shareId, thread: "t-events", message: "second" },
      }),
    ]);
    expect((await s.notices(OWNER)).map((row) => row.title)).toEqual(["Ana replied in #events"]);
  });

  it("writes no Notice and no push for someone who cannot read the chat", async () => {
    const s = await seed();
    await s.recipient("ana");
    s.bindPush("ana");
    s.bindPush("ben");
    await s.ownerSays("private", "t-general", "@Ana should not see this");
    await s.ownerSays("room", "t-events", "@Ben should not see this either");
    for (const userId of ["ana", "ben"]) {
      expect(await s.notices(userId), userId).toEqual([]);
      expect(s.pushes(userId), userId).toEqual([]);
    }
  });
});

describe("a Notice its recipient can no longer open", () => {
  it("keeps a mention's words but no link once the share ends, writes no new one, and keeps the owner's", async () => {
    const s = await seed();
    const ana = await s.recipient("ana");
    await ana.says("ask", "t-events", "@Kim are we on?");
    await s.ownerSays("plan", "t-events", "@Ana the surprise is on Friday");
    const held = await s.chatPage("ana");
    expect(held.notices).toEqual([
      expect.objectContaining({
        target: { share: ana.shareId, thread: "t-events", message: "plan" },
      }),
    ]);
    const owner0 = await s.notices(OWNER);
    expect(owner0).toHaveLength(1);

    const revoked = await s.h(
      request(OWNER, `/sync/shares/${ana.canvasShareId}/revoke`, { method: "POST" }),
    );
    expect(revoked.status, await revoked.clone().text()).toBe(200);
    s.bindPush("ana");
    await s.ownerSays("later", "t-events", "@Ana one more thing");

    // As with any share that ends, what she was told stays, and nothing opens the chat.
    for (const [name, read] of [
      ["fresh", await s.chatPage("ana")],
      ["after the held cursor", await s.chatPage("ana", held.nextCursor)],
    ] as const) {
      expect(read.notices, name).toEqual([
        expect.objectContaining({
          title: "Kim mentioned you in #Print fair",
          body: "@Ana the surprise is on Friday",
          target: null,
        }),
      ]);
    }
    expect(s.pushes("ana")).toEqual([]);
    expect(await s.notices(OWNER)).toEqual(owner0);
  });
});

describe("a deleted message's Notices", () => {
  const remove = (
    s: Awaited<ReturnType<typeof seed>>,
    as: string,
    messageId: string,
    threadId: string,
  ) => post(s.h, as, `/sync/${WORKSPACE}/chat/messages/${messageId}/delete`, { threadId });
  const storedBodies = (s: Awaited<ReturnType<typeof seed>>) =>
    s.storage.db
      .prepare("SELECT * FROM sync_relay_notices")
      .all()
      .map((row) => JSON.stringify(row));

  it("removes each recipient's Notice, moves the head a parked read waits on, and keeps no copy of the body", async () => {
    const s = await seed();
    await s.recipient("ana");
    const bo = await s.recipient("bo");
    const held = (await s.noticePage("ana")).nextCursor;
    await bo.says("ask", "t-quiet", "@Ana @Kim the secret plan");
    const caughtUp = (await s.noticePage("ana")).nextCursor;
    expect((await s.notices("ana")).map((row) => row.target?.message)).toEqual(["ask"]);
    expect((await s.notices(OWNER)).map((row) => row.target?.message)).toEqual(["ask"]);

    // A parked read wakes when the head it compares moves.
    const head = s.storage.noticeHead("ana");
    expect((await remove(s, "bo", "ask", "t-quiet")).status).toBe(404);
    expect((await remove(s, OWNER, "ask", "t-quiet")).status).toBe(200);
    expect(s.storage.noticeHead("ana")).not.toBe(head);
    expect((await s.noticePage("ana", caughtUp)).notices).toEqual([
      expect.objectContaining({ removed: true, body: "" }),
    ]);
    expect(await s.notices("ana")).toEqual([]);
    expect(await s.notices(OWNER)).toEqual([]);
    expect((await s.noticePage("ana", held)).notices).toEqual([
      expect.objectContaining({ removed: true, body: "" }),
    ]);
    expect(storedBodies(s).some((row) => row.includes("secret plan"))).toBe(false);
  });
});
