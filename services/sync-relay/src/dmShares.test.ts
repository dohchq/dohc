import { namedShareOrigin } from "./relayLogInputs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  appendLog,
  chatChannelCreate,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  logOp,
  request,
  resetOpSeq,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

function handler(storage: SyncRelayStorage): SyncRelayHandler {
  let nextShare = 0;
  return testHandler(storage, { nowMs: () => 7777, newShareId: () => `dmshare-${nextShare++}` });
}

const OWNER = "alice";
const MEMBER = "bob";
const WORKSPACE = "workspace-dm";
const DM_WIRE = "channel_dm_wire_1";
const OTHER_WIRE = "channel_private_wire_2";

async function createWorkspace(h: SyncRelayHandler): Promise<void> {
  await claimWorkspace(h, OWNER, WORKSPACE);
}

const chatOp = logOp;

function dmChannelCreate(wireId = DM_WIRE): ReturnType<typeof chatOp> {
  return chatOp(
    "chat.channel.create",
    chatChannelCreate(wireId, { name: "bob@dohc.test", slug: "bob-dohc-test", kind: "dm" }).payload,
  );
}

function dmThreadCreate(wireId = DM_WIRE, threadId = "thread-dm-1"): ReturnType<typeof chatOp> {
  return chatOp(
    "chat.thread.create",
    chatThreadCreate(threadId, wireId, { slug: "bob-dohc-test" }).payload,
  );
}

// A message binds only by threadId — it never carries a channelWireId, exactly
// like a solo or shared-channel message. The relay derives scope from the thread's create.
function dmMessage(
  body: string,
  overrides: Record<string, unknown> = {},
): ReturnType<typeof chatOp> {
  const op = chatOp("chat.message.append", {});
  const seq = op.originSeq;
  op.payload = {
    messageId: `message-${seq}`,
    threadId: "thread-dm-1",
    authorKind: "human",
    authorDisplayName: "Alice",
    authorUserId: OWNER,
    body,
    createdAtMs: 3 + seq,
    ...overrides,
  };
  return op;
}

async function appendOwnerOps(h: SyncRelayHandler, ops: unknown[]): Promise<void> {
  await appendLog(h, OWNER, WORKSPACE, ops, { originId: "origin-owner" });
}

async function createDmGrant(
  h: SyncRelayHandler,
  body: Record<string, unknown> = {
    recipientEmail: `${MEMBER}@dohc.test`,
    channelWireId: DM_WIRE,
    access: "read-write",
  },
): Promise<string> {
  return createShare(h, OWNER, WORKSPACE, body);
}

// A member-append op: the client supplies its own originSeq (client-sequenced,
// not a server-owned space). The relay namespaces the origin id.
function memberMessage(
  originSeq: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    originSeq,
    opKind: "chat.message.append",
    payload: {
      messageId: `member-message-${originSeq}`,
      threadId: "thread-dm-1",
      authorKind: "human",
      authorDisplayName: "Bob",
      authorUserId: MEMBER,
      body: "hi alice",
      createdAtMs: 5000,
      ...overrides,
    },
    recordedAtMs: 5000,
  };
}

async function memberAppend(
  h: SyncRelayHandler,
  shareId: string,
  ops: unknown[],
  originId = "origin-member",
): Promise<Response> {
  return h(request(MEMBER, `/sync/shares/${shareId}/log`, jsonBody({ originId, ops })));
}

async function fetchSharedOps(
  h: SyncRelayHandler,
  userId: string,
  shareId: string,
): Promise<Array<Record<string, unknown>>> {
  const response = await h(request(userId, `/sync/shares/${shareId}/log?since=0`));
  expect(response.status).toBe(200);
  return (await json(response)).ops as Array<Record<string, unknown>>;
}

describe("DM grants over the relay", () => {
  beforeEach(() => {
    resetOpSeq();
  });

  it("lets a participant append through the member route under a share-namespaced origin", async () => {
    const h = handler(await testStorage());
    await createWorkspace(h);
    await appendOwnerOps(h, [dmChannelCreate(), dmThreadCreate(), dmMessage("hello bob")]);
    const shareId = await createDmGrant(h);

    const post = await memberAppend(h, shareId, [memberMessage(0)]);
    expect(post.status).toBe(200);
    expect((await json(post)).inserted).toBe(1);

    const memberOps = await fetchSharedOps(h, MEMBER, shareId);
    const memberAuthored = memberOps.find(
      (op) => (op.payload as Record<string, unknown>).body === "hi alice",
    )!;
    expect(memberAuthored.originId).toBe(namedShareOrigin(shareId, MEMBER, "origin-member"));
    expect(memberAuthored.originSeq).toBe(0);

    const ownerLog = await json(await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0`)));
    const ownerBodies = (ownerLog.ops as Array<Record<string, unknown>>)
      .filter((op) => op.opKind === "chat.message.append")
      .map((op) => (op.payload as Record<string, unknown>).body);
    expect(ownerBodies).toContain("hi alice");
  });

  it("Rejects member ops outside the granted channel scope, atomically (thread-binding)", async () => {
    const h = handler(await testStorage());
    await createWorkspace(h);
    // Seed both the DM thread and a thread bound to another channel: under
    // thread-binding, the rejection must be exercised against a thread that
    // resolves to OTHER_WIRE (or an unbound thread), not a self-claimed
    // channelWireId on the message.
    await appendOwnerOps(h, [
      dmChannelCreate(),
      dmThreadCreate(),
      chatOp("chat.channel.create", {
        channelId: "channel-other",
        name: "other",
        slug: "other",
        kind: "channel",
        createdAtMs: 1,
        wireId: OTHER_WIRE,
      }),
      chatOp("chat.thread.create", {
        threadId: "thread-other",
        title: "",
        createdAtMs: 2,
        channelSlug: "other",
        channelWireId: OTHER_WIRE,
      }),
    ]);
    const shareId = await createDmGrant(h);

    const cases: Array<Record<string, unknown>> = [
      {
        originSeq: 1,
        opKind: "chat.message.append",
        payload: {
          messageId: "x1",
          threadId: "thread-other",
          authorKind: "human",
          authorDisplayName: "Bob",
          authorUserId: MEMBER,
          body: "cross-channel write",
          createdAtMs: 5000,
        },
        recordedAtMs: 5000,
      },
      {
        originSeq: 1,
        opKind: "chat.message.append",
        payload: {
          messageId: "x2",
          threadId: "thread-nowhere",
          authorKind: "human",
          authorDisplayName: "Bob",
          authorUserId: MEMBER,
          body: "unaddressed write",
          createdAtMs: 5000,
        },
        recordedAtMs: 5000,
      },
      // A forged re-bind: thread.create claiming the granted channel for the
      // owner's existing OTHER-channel thread (earliest-binding must win).
      {
        originSeq: 1,
        opKind: "chat.thread.create",
        payload: { threadId: "thread-other", title: "", createdAtMs: 1, channelWireId: DM_WIRE },
        recordedAtMs: 5000,
      },
      {
        originSeq: 1,
        opKind: "chat.thread.create",
        payload: {
          threadId: "evil-thread",
          title: "",
          createdAtMs: 1,
          channelWireId: DM_WIRE,
          linkedObjectId: "object-1",
        },
        recordedAtMs: 5000,
      },
    ];
    for (const op of cases) {
      const response = await memberAppend(h, shareId, [memberMessage(0), op]);
      expect(response.status, JSON.stringify(op)).toBe(403);
      expect((await json(response)).code).toBe("share_op_rejected");
    }
    const ops = await fetchSharedOps(h, MEMBER, shareId);
    expect(ops.filter((op) => op.opKind === "chat.message.append")).toEqual([]);
  });

  it("refuses appends through a read-only chat grant and through a PATH grant", async () => {
    const h = handler(await testStorage());
    await createWorkspace(h);
    await appendOwnerOps(h, [dmChannelCreate(), dmThreadCreate()]);
    const readOnlyShareId = await createDmGrant(h, {
      recipientEmail: `${MEMBER}@dohc.test`,
      channelWireId: DM_WIRE,
      access: "read-only",
    });
    const post = await memberAppend(h, readOnlyShareId, [memberMessage(0)]);
    expect(post.status).toBe(403);
    expect((await json(post)).code).toBe("share_read_only");
    expect((await fetchSharedOps(h, MEMBER, readOnlyShareId)).length).toBe(2);

    const pathShareId = (
      await json(
        await h(
          request(
            OWNER,
            `/sync/${WORKSPACE}/shares`,
            jsonBody({ recipientEmail: `${MEMBER}@dohc.test`, paths: ["docs"], access: "view" }),
          ),
        ),
      )
    ).shareId as string;
    const pathPost = await memberAppend(h, pathShareId, [memberMessage(0)]);
    expect(pathPost.status).toBe(403);
    expect((await json(pathPost)).code).toBe("share_read_only");
  });
});
